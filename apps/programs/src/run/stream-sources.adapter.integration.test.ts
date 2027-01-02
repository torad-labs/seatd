import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { WAIT_FOR_CAPABILITY } from "@seatd/protocol/verb-channels";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "./_daemon-stand-in.ts";
import {
  buildTimerUnitPlan,
  isPidAlive,
  mismatchedTimerObservations,
  waitForExit,
  waitForPidFile,
} from "./_stream-source-plans.ts";
import { launch } from "./program.service.ts";
import { replay } from "./reactions.policy.ts";
import { MAX_LINE_CHARS, releaseCommandStreams, retireCommandStreams } from "./stream-command.adapter.ts";
import { commandEnvironment } from "./stream-command.policy.ts";
import { pollDaemonStreamBatch, type StreamPollBatch } from "./stream-observer.adapter.ts";

const TIMEOUT_MS = 10_000;
const TIMER_INTERVAL_MS = 25;
const SLEEP_FOR_TICK_MS = 35;
const PID_POLL_MS = 15;
const OVERFLOW_EXTRA_CHARS = 64;

function admitTimerRun(db: WorkflowStore): {
  store: Endpoints;
  journal: ReactionStore;
  timer: ReturnType<typeof cap.stream>;
} {
  const store = new Endpoints(db);
  const journal = new ReactionStore(db);
  const timer = cap.stream("heartbeat", {
    source: "timer",
    intervalMs: TIMER_INTERVAL_MS,
    events: ["poll.tick"],
    scope: "ticks",
    keyField: "tick",
  });
  journal.admit(
    launch({ plan: buildTimerUnitPlan(timer), input: "subject-1", run: "timer-run" }, "launch-1"),
    Date.now(),
  );
  journal.commit("timer-run", 0, { input: { kind: "reduce" }, at: Date.now() });
  return { store, journal, timer };
}

test("timer stream anchors on first poll, delivers idempotent keyed ticks, and replays offline", async () => {
  using dir = replayDirectory();
  using _edge = standIn(dir.path, [WAIT_FOR_CAPABILITY], {});
  using db = new WorkflowStore(":memory:");
  const { store, journal, timer } = admitTimerRun(db);
  const runId = "timer-run";
  const limit = { deadline: Date.now() + TIMEOUT_MS, signal: new AbortController().signal };
  const anchored = await pollDaemonStreamBatch(dir.path, { run: runId, capability: timer, store, limit });
  expect(anchored.observations).toEqual([]);
  expect(store.commitStreamBatch(runId, { ...anchored, journal, subject: "subject-1", at: Date.now() })).toBe(
    0,
  );
  for (const bad of mismatchedTimerObservations()) {
    expect(() =>
      store.commitStreamBatch(runId, { observations: [bad], journal, subject: "subject-1", at: Date.now() }),
    ).toThrow("Observation outside the declared stream");
  }
  await Bun.sleep(SLEEP_FOR_TICK_MS);
  const firstTick = await pollDaemonStreamBatch(dir.path, { run: runId, capability: timer, store, limit });
  const commitAt = Date.now();
  expect(store.commitStreamBatch(runId, { ...firstTick, journal, subject: "subject-1", at: commitAt })).toBe(
    1,
  );
  expect(store.commitStreamBatch(runId, { ...firstTick, journal, subject: "subject-1", at: commitAt })).toBe(
    0,
  );
  const history = journal.history(runId);
  expect(history.entries.at(-1)?.input).toMatchObject({
    kind: "keyed",
    eventId: "stream:heartbeat:1",
    scope: "ticks",
    key: "1",
    event: "poll.tick",
  });
  expect(replay(history)).toEqual(journal.read(runId).cut);
});

/** Everything the pipe recorded for the workflows of `root`, beside their own journal. */
async function recordedIn(root: string): Promise<string> {
  const files = [...new Bun.Glob("workflows.pipes/*/*").scanSync(root)];
  const texts = await Promise.all(files.map((name) => Bun.file(`${root}/${name}`).text()));
  return texts.join("");
}

/** Polls and commits, as the coordinator does, until `count` events have come. */
async function collectCommandEvents(
  options: Parameters<typeof pollDaemonStreamBatch>[1] & { readonly root: string; readonly store: Endpoints },
  count: number,
): Promise<readonly StreamPollBatch["observations"][number][]> {
  const seen: StreamPollBatch["observations"][number][] = [];
  while (seen.length < count) {
    const { observations, cursorUpdate } = await pollDaemonStreamBatch(options.root, options);
    seen.push(...observations);
    if (cursorUpdate !== undefined) {
      options.store.saveStreamCursor(cursorUpdate);
    }
    await Bun.sleep(PID_POLL_MS);
  }
  return seen;
}

test("rig.* channel signals carry their topic, and NDJSON lines page in order until the whole pipeline retires", async () => {
  using dir = replayDirectory();
  const signaled = new Set(["rig.train.succeeded"]);
  using _edge = standIn(dir.path, [WAIT_FOR_CAPABILITY], {
    undefined: ({ channel }: JsonObject) => {
      if (typeof channel !== "string") {
        return { ok: false, error: "MALFORMED", reason: "Expected channel" };
      }
      return { ok: true, result: { channel, signaled: signaled.delete(channel) } };
    },
  });
  using db = new WorkflowStore(":memory:");
  const store = new Endpoints(db);
  const limit = { deadline: Date.now() + TIMEOUT_MS, signal: new AbortController().signal };
  const rigStream = cap.stream("rigTopics", { source: "channels", events: ["rig.train.succeeded"] });
  const channelBatch = await pollDaemonStreamBatch(dir.path, {
    run: "ch-run",
    capability: rigStream,
    store,
    limit,
  });
  expect(channelBatch.observations).toMatchObject([
    {
      kind: "event",
      payload: { channel: "rig.train.succeeded", namespace: "rig", topic: "train", signal: "succeeded" },
    },
  ]);

  const pidPath = `${dir.path}/producer.pid`;
  const producerPath = `${dir.path}/producer.mjs`;
  await Bun.write(
    producerPath,
    [
      `await Bun.write(${JSON.stringify(pidPath)}, String(process.pid));`,
      `process.stdout.write(JSON.stringify({ key: "step-1", loss: 1.5 }) + "\\n");`,
      `process.stdout.write(JSON.stringify({ event: "unwatched", key: "skip", loss: 9.9 }) + "\\n");`,
      `process.stdout.write(JSON.stringify({ event: "metric.logged", key: "step-2", loss: 0.4 }) + "\\n");`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  // The producer is the shell's child, not the coordinator's.
  const capability = cap.stream("metrics", {
    source: "command",
    cmd: ["/bin/sh", "-c", `"${process.execPath}" "${producerPath}" | cat`],
    events: ["metric.logged"],
  });
  const run = "cmd-run";
  const rows = await collectCommandEvents({ root: dir.path, run, capability, store, limit, maxEvents: 1 }, 2);
  expect(rows).toMatchObject([
    { cursor: 1, payload: { key: "step-1", loss: 1.5 } },
    { cursor: 3, payload: { key: "step-2", loss: 0.4 } },
  ]);
  const pid = await waitForPidFile(pidPath);
  expect(isPidAlive(pid)).toBe(true);
  await retireCommandStreams(store, run);
  await waitForExit(pid);
  expect(isPidAlive(pid)).toBe(false);
  expect(await recordedIn(dir.path)).toContain("step-2");
});

const envOf = (entries: readonly (readonly [string, string])[]): Record<string, string> =>
  Object.fromEntries(entries);

test("commandEnvironment applies SEATD_SEAT_PATH, exempts PATH from denylist, and propagates sanitized env to producers", async () => {
  const sanitized = commandEnvironment(
    envOf([
      ["PATH", "/usr/bin"],
      ["SEATD_SEAT_PATH", "/opt/seat/bin:/usr/bin"],
      ["SEATD_ENV_DENYLIST", '["PATH","SECRET_*"]'],
      ["SECRET_TOKEN", "withheld"],
      ["KEEP_VAR", "present"],
      ["SEATD_TOKEN", "authority"],
    ]),
  );
  expect(sanitized).toEqual(
    envOf([
      ["PATH", "/opt/seat/bin:/usr/bin"],
      ["KEEP_VAR", "present"],
    ]),
  );
  const deniedOnly = commandEnvironment(
    envOf([
      ["PATH", "/usr/local/bin"],
      ["SEATD_ENV_DENYLIST", '["PATH"]'],
    ]),
  );
  expect(deniedOnly).toEqual(envOf([["PATH", "/usr/local/bin"]]));
  expect(() => commandEnvironment(envOf([["SEATD_ENV_DENYLIST", "not-json"]]))).toThrow("JSON array");

  using dir = replayDirectory();
  using db = new WorkflowStore(":memory:");
  const store = new Endpoints(db);
  const limit = { deadline: Date.now() + TIMEOUT_MS, signal: new AbortController().signal };
  const envPidPath = `${dir.path}/env-probe.pid`;
  const envScript = `${dir.path}/env-probe.mjs`;
  await Bun.write(
    envScript,
    `await Bun.write(${JSON.stringify(envPidPath)}, String(process.pid)); process.stdout.write(JSON.stringify({ event: "env.read", hasPath: Boolean(process.env.PATH), hasToken: Boolean(process.env.SEATD_TOKEN) }) + "\\n"); setInterval(() => {}, 1000);`,
  );
  const envCap = cap.stream("envProbe", {
    source: "command",
    cmd: [process.execPath, envScript],
    events: ["env.read"],
  });
  const observed = await collectCommandEvents(
    { root: dir.path, run: "env-run", capability: envCap, store, limit },
    1,
  );
  expect(observed).toMatchObject([{ payload: { hasPath: true, hasToken: false } }]);
  const envPid = await waitForPidFile(envPidPath);
  await retireCommandStreams(store, "env-run");
  await waitForExit(envPid);
  expect(isPidAlive(envPid)).toBe(false);
});

test("oversize NDJSON lines stop runaway producers immediately while preserving buffered prefix events", async () => {
  using dir = replayDirectory();
  using db = new WorkflowStore(":memory:");
  const store = new Endpoints(db);
  const limit = { deadline: Date.now() + TIMEOUT_MS, signal: new AbortController().signal };
  const floodPidPath = `${dir.path}/flood.pid`;
  const floodScript = `${dir.path}/flood.mjs`;
  await Bun.write(
    floodScript,
    [
      `await Bun.write(${JSON.stringify(floodPidPath)}, String(process.pid));`,
      `process.stdout.write(JSON.stringify({ event: "metric.logged", key: "before-flood", loss: 0.2 }) + "\\n");`,
      `process.stdout.write("x".repeat(${String(MAX_LINE_CHARS + OVERFLOW_EXTRA_CHARS)}));`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  const floodCap = cap.stream("flood", {
    source: "command",
    cmd: [process.execPath, floodScript],
    events: ["metric.logged"],
  });
  const prefix = await collectCommandEvents(
    { root: dir.path, run: "flood-run", capability: floodCap, store, limit },
    1,
  );
  expect(prefix).toMatchObject([{ cursor: 1, payload: { key: "before-flood", loss: 0.2 } }]);
  const floodPid = await waitForPidFile(floodPidPath);
  await waitForExit(floodPid);
  expect(isPidAlive(floodPid)).toBe(false);
  await expect(
    pollDaemonStreamBatch(dir.path, { run: "flood-run", capability: floodCap, store, limit }),
  ).rejects.toThrow("NDJSON line limit");
});

test("releaseCommandStreams escalates to SIGKILL when a detached producer ignores SIGTERM", async () => {
  using dir = replayDirectory();
  using db = new WorkflowStore(":memory:");
  const store = new Endpoints(db);
  const limit = { deadline: Date.now() + TIMEOUT_MS, signal: new AbortController().signal };
  const stubbornPidPath = `${dir.path}/stubborn.pid`;
  const stubbornScript = `${dir.path}/stubborn.mjs`;
  await Bun.write(
    stubbornScript,
    [
      'process.on("SIGTERM", () => {});',
      `await Bun.write(${JSON.stringify(stubbornPidPath)}, String(process.pid));`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  const stubbornCap = cap.stream("stubborn", {
    source: "command",
    cmd: [process.execPath, stubbornScript],
    events: ["metric.logged"],
  });
  await pollDaemonStreamBatch(dir.path, { run: "stubborn-run", capability: stubbornCap, store, limit });
  const stubbornPid = await waitForPidFile(stubbornPidPath);
  expect(isPidAlive(stubbornPid)).toBe(true);
  releaseCommandStreams(store);
  await waitForExit(stubbornPid);
  expect(isPidAlive(stubbornPid)).toBe(false);
});
