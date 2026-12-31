import { expect, test } from "bun:test";
import { cap } from "@seatd/program/capabilities";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import { WAIT_FOR_CAPABILITY } from "@seatd/protocol/verb-channels";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { ReactionStore } from "../adapters/sqlite/reactions.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { standIn } from "./_daemon-stand-in.ts";
import { buildTimerUnitPlan } from "./_stream-source-plans.ts";
import { launch } from "./program.service.ts";
import { replay } from "./reactions.policy.ts";
import { retireCommandStreams } from "./stream-command.adapter.ts";
import { pollDaemonStreamBatch, type StreamPollBatch } from "./stream-observer.adapter.ts";

const TIMEOUT_MS = 10_000;
const TIMER_INTERVAL_MS = 25;
const SLEEP_FOR_TICK_MS = 35;
const PID_POLL_MS = 15;
const MAX_PID_POLLS = 100;

function isPidAlive(pid: number): boolean {
  const probe = Bun.spawnSync(["kill", "-0", String(pid)], { stdout: "ignore", stderr: "ignore" });
  return probe.exitCode === 0;
}

async function waitForPidFile(pidPath: string): Promise<number> {
  for (let attempt = 0; attempt < MAX_PID_POLLS; attempt += 1) {
    const file = Bun.file(pidPath);
    if (await file.exists()) {
      const parsed = Number.parseInt((await file.text()).trim(), 10);
      if (Number.isSafeInteger(parsed) && parsed > 0) {
        return parsed;
      }
    }
    await Bun.sleep(PID_POLL_MS);
  }
  throw new Error(`Timed out waiting for pid file ${pidPath}`);
}

/** The group is killed at once, but its orphans are reaped by init a moment later. */
async function waitForExit(pid: number): Promise<void> {
  for (let attempt = 0; attempt < MAX_PID_POLLS && isPidAlive(pid); attempt += 1) {
    await Bun.sleep(PID_POLL_MS);
  }
}

test("timer stream anchors on first poll, delivers idempotent keyed ticks, and replays offline", async () => {
  using dir = replayDirectory();
  using _edge = standIn(dir.path, [WAIT_FOR_CAPABILITY], {});
  using db = new WorkflowStore(":memory:");
  const store = new Endpoints(db);
  const journal = new ReactionStore(db);
  const timer = cap.stream("heartbeat", {
    source: "timer",
    intervalMs: TIMER_INTERVAL_MS,
    events: ["poll.tick"],
    scope: "ticks",
    keyField: "tick",
  });
  const runId = "timer-run";
  journal.admit(
    launch({ plan: buildTimerUnitPlan(timer), input: "subject-1", run: runId }, "launch-1"),
    Date.now(),
  );
  journal.commit(runId, 0, { input: { kind: "reduce" }, at: Date.now() });

  const limit = { deadline: Date.now() + TIMEOUT_MS, signal: new AbortController().signal };
  const anchored = await pollDaemonStreamBatch(dir.path, { run: runId, capability: timer, store, limit });
  expect(anchored.observations).toEqual([]);
  expect(store.commitStreamBatch(runId, { ...anchored, journal, subject: "subject-1", at: Date.now() })).toBe(
    0,
  );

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

/** Polls and commits, as the coordinator does, until `count` events have come. */
async function collectCommandEvents(
  options: Parameters<typeof pollDaemonStreamBatch>[1] & { readonly store: Endpoints },
  count: number,
): Promise<readonly StreamPollBatch["observations"][number][]> {
  const seen: StreamPollBatch["observations"][number][] = [];
  while (seen.length < count) {
    const { observations, cursorUpdate } = await pollDaemonStreamBatch("", options);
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
  const rows = await collectCommandEvents({ run, capability, store, limit, maxEvents: 1 }, 2);
  expect(rows).toMatchObject([
    { cursor: 1, payload: { key: "step-1", loss: 1.5 } },
    { cursor: 3, payload: { key: "step-2", loss: 0.4 } },
  ]);
  const pid = await waitForPidFile(pidPath);
  expect(isPidAlive(pid)).toBe(true);
  await retireCommandStreams(store, run);
  await waitForExit(pid);
  expect(isPidAlive(pid)).toBe(false);
});
