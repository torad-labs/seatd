import { expect, test } from "bun:test";
import { connectPrograms } from "@seatd/client/program-client";
import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { withoutSeatdOwn } from "@seatd/protocol/seatd-environment";
import { SEATD_VARIABLE } from "@seatd/protocol/seatd-variables";
import { plainPlace, removePlace } from "../../../daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import {
  buildDaemonEventsSpec,
  buildNdjsonBurstSpec,
  buildTimerAndChannelSpec,
  TARGET_STEP_COUNT,
} from "./_stream-driver-specs.ts";
import { bootStreamDaemon, isPidAlive, waitForPidFile, waitForSettled } from "./_stream-driver-world.ts";

const CLI = Bun.fileURLToPath(new URL("../../../cli/src/cli/seatd-entry.ts", import.meta.url));
const POLL_WAIT_MS = 25;
const MAX_POLL_ATTEMPTS = 600;
const SLOW_WORKER_MS = 75;

async function waitForRunningPhase(wf: ReturnType<typeof connectPrograms>, id: string): Promise<void> {
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
    const shown: JsonValue = JSON.parse(JSON.stringify(await wf.show({ id })));
    if (isJsonObjectValue(shown) && isJsonObjectValue(shown.cut) && shown.cut.phase !== "pending") {
      return;
    }
    await Bun.sleep(POLL_WAIT_MS);
  }
}

/** The second tick has come: the program recorded the first, and arms no tick again. */
async function waitForSecondTick(wf: ReturnType<typeof connectPrograms>, id: string): Promise<void> {
  for (let attempt = 0; attempt < MAX_POLL_ATTEMPTS; attempt += 1) {
    const snap: JsonValue = JSON.parse(JSON.stringify(await wf.show({ id })));
    if (
      isJsonObjectValue(snap) &&
      isJsonObjectValue(snap.cut) &&
      snap.cut.phase === "waiting" &&
      snap.cut.rule === "on-tick"
    ) {
      return;
    }
    await Bun.sleep(POLL_WAIT_MS);
  }
  throw new Error("The second tick never came");
}

async function writeNdjsonBurstFixtures(wsPath: string): Promise<{
  readonly ledgerPath: string;
  readonly workerPath: string;
  readonly settlePidPath: string;
  readonly settleProducerPath: string;
  readonly cancelPidPath: string;
  readonly cancelProducerPath: string;
}> {
  const ledgerPath = `${wsPath}/tasks.jsonl`;
  const workerPath = `${wsPath}/slow-worker.mjs`;
  await Bun.write(
    workerPath,
    [
      "import { appendFileSync, readFileSync, existsSync } from 'node:fs';",
      "const body = await Bun.stdin.json();",
      `await Bun.sleep(${String(SLOW_WORKER_MS)});`,
      `appendFileSync(${JSON.stringify(ledgerPath)}, JSON.stringify(body) + "\\n");`,
      `const lines = existsSync(${JSON.stringify(ledgerPath)}) ? readFileSync(${JSON.stringify(ledgerPath)}, 'utf8').trim().split('\\n').filter(Boolean) : [];`,
      "process.stdout.write(JSON.stringify({ processedCount: lines.length }) + '\\n');",
    ].join("\n"),
  );
  const settlePidPath = `${wsPath}/producer-settle.pid`;
  const settleProducerPath = `${wsPath}/producer-settle.mjs`;
  await Bun.write(
    settleProducerPath,
    [
      `await Bun.write(${JSON.stringify(settlePidPath)}, String(process.pid));`,
      `process.stdout.write(JSON.stringify({ event: "task.arrived", key: "task-1", seqNum: 1 }) + "\\n");`,
      `process.stdout.write(JSON.stringify({ event: "task.arrived", key: "task-2", seqNum: 2 }) + "\\n");`,
      `process.stdout.write(JSON.stringify({ event: "task.arrived", key: "task-3", seqNum: 3 }) + "\\n");`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  const cancelPidPath = `${wsPath}/producer-cancel.pid`;
  const cancelProducerPath = `${wsPath}/producer-cancel.mjs`;
  await Bun.write(
    cancelProducerPath,
    [
      `await Bun.write(${JSON.stringify(cancelPidPath)}, String(process.pid));`,
      "setInterval(() => {}, 1000);",
    ].join("\n"),
  );
  return { ledgerPath, workerPath, settlePidPath, settleProducerPath, cancelPidPath, cancelProducerPath };
}

test("mid-run timer and channels cap.stream drive reactive rules and rig.* topic signals with offline replay", async () => {
  const place = await plainPlace("private");
  const daemon = await bootStreamDaemon(place);
  using wsDir = replayDirectory();
  const ledgerPath = `${wsDir.path}/labels.jsonl`;
  const workerPath = `${wsDir.path}/worker.mjs`;
  await Bun.write(
    workerPath,
    [
      "import { appendFileSync } from 'node:fs';",
      "const body = await Bun.stdin.json();",
      `appendFileSync(${JSON.stringify(ledgerPath)}, JSON.stringify(body) + "\\n");`,
      "process.stdout.write(JSON.stringify({ label: body.label }) + '\\n');",
    ].join("\n"),
  );
  try {
    const wf = connectPrograms(`${place.root}/seatd.sock`, { token: daemon.token });
    const built = buildTimerAndChannelSpec(wsDir.path, workerPath);
    const runId = "midrun-timer-channel";
    await wf.run({ id: runId, plan: built.plan, objective: built.objective, subject: "train-loop" });
    await waitForRunningPhase(wf, runId);
    await waitForSecondTick(wf, runId);

    const signal = Bun.spawn([process.execPath, CLI, "signal-channel", "rig.train.succeeded"], {
      env: { ...withoutSeatdOwn(Bun.env), [SEATD_VARIABLE.root.current]: place.root },
      stdout: "ignore",
    });
    expect(await signal.exited).toBe(0);
    const finalShown = await waitForSettled(wf, runId);
    expect(finalShown).toMatchObject({
      cut: { phase: "closed", disposition: "success", values: { lastSignal: "succeeded" } },
      endpoint: { settled: true },
    });
    const recordedLines = (await Bun.file(ledgerPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(recordedLines).toEqual([{ label: "tick" }, { label: "train" }]);
    expect(await wf.replay({ id: runId })).toMatchObject({ phase: "closed", disposition: "success" });
  } finally {
    await daemon.close();
    await removePlace(place);
  }
});

test("mid-run command NDJSON cap.stream queues bursts across slow in-flight actions, retires its producer on settlement and cancel, and replays offline", async () => {
  const place = await plainPlace("private");
  const daemon = await bootStreamDaemon(place);
  using wsDir = replayDirectory();
  const fixtures = await writeNdjsonBurstFixtures(wsDir.path);
  try {
    const wf = connectPrograms(`${place.root}/seatd.sock`, { token: daemon.token });
    const settleSpec = buildNdjsonBurstSpec(wsDir.path, fixtures.workerPath, fixtures.settleProducerPath);
    const settleRunId = "ndjson-burst-run";
    await wf.run({
      id: settleRunId,
      plan: settleSpec.plan,
      objective: settleSpec.objective,
      subject: "burst",
    });
    const settlePid = await waitForPidFile(fixtures.settlePidPath);
    const finalShown = await waitForSettled(wf, settleRunId);
    expect(isPidAlive(settlePid)).toBe(false);
    expect(finalShown).toMatchObject({
      cut: { phase: "closed", disposition: "success", values: { processedCount: TARGET_STEP_COUNT + 1 } },
      endpoint: { settled: true },
    });
    const processed = (await Bun.file(fixtures.ledgerPath).text())
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(processed).toEqual([
      { taskId: "boot", seqNum: 0 },
      { taskId: "task-1", seqNum: 1 },
      { taskId: "task-2", seqNum: 2 },
      { taskId: "task-3", seqNum: 3 },
    ]);
    expect(await wf.replay({ id: settleRunId })).toMatchObject({ phase: "closed", disposition: "success" });

    // The worker counts the lines of its ledger, and the second run counts from its own start.
    await Bun.file(fixtures.ledgerPath).delete();
    const cancelSpec = buildNdjsonBurstSpec(wsDir.path, fixtures.workerPath, fixtures.cancelProducerPath);
    const cancelRunId = "ndjson-cancel-run";
    await wf.run({
      id: cancelRunId,
      plan: cancelSpec.plan,
      objective: cancelSpec.objective,
      subject: "cancel",
    });
    const cancelPid = await waitForPidFile(fixtures.cancelPidPath);
    expect(isPidAlive(cancelPid)).toBe(true);
    await wf.cancel({ id: cancelRunId });
    await waitForSettled(wf, cancelRunId);
    expect(isPidAlive(cancelPid)).toBe(false);
  } finally {
    await daemon.close();
    await removePlace(place);
  }
});

test("mid-run daemon-events cap.stream delivers enriched seat spawn and exit metadata and replays offline", async () => {
  const place = await plainPlace("private");
  const daemon = await bootStreamDaemon(place);
  using wsDir = replayDirectory();
  const workerPath = `${wsDir.path}/record-seat.mjs`;
  await Bun.write(
    workerPath,
    [
      "const body = await Bun.stdin.json();",
      "process.stdout.write(JSON.stringify({ label: body.label }) + '\\n');",
    ].join("\n"),
  );
  try {
    const wf = connectPrograms(`${place.root}/seatd.sock`, { token: daemon.token });
    const built = buildDaemonEventsSpec(wsDir.path, workerPath);
    const runId = "daemon-events-midrun";
    await wf.run({ id: runId, plan: built.plan, objective: built.objective, subject: "fleet-watch" });
    await waitForRunningPhase(wf, runId);
    await Bun.sleep(SLOW_WORKER_MS);

    const spawned = await daemon.host.spawn({
      seat: "observed-worker",
      provider: "/bin/sh",
      argv: ["/bin/sh", "-c", "exit 0"],
      workDir: wsDir.path,
    });
    expect(spawned.ok).toBe(true);
    const finalShown = await waitForSettled(wf, runId);
    expect(finalShown).toMatchObject({
      cut: { phase: "closed", disposition: "success", values: { exitedSeat: "observed-worker" } },
      endpoint: { settled: true },
    });
    expect(await wf.replay({ id: runId })).toMatchObject({ phase: "closed", disposition: "success" });
  } finally {
    await daemon.close();
    await removePlace(place);
  }
});
