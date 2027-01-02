import { expect, test } from "bun:test";
import { connectPrograms } from "@seatd/client/program-client";
import { cap } from "@seatd/program/capabilities";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { plainPlace, removePlace } from "../../../daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { Endpoints } from "../adapters/sqlite/endpoints.sqlite.ts";
import { WorkflowStore } from "../adapters/sqlite/workflows.sqlite.ts";
import { pollDaemonStreamBatch } from "../run/stream-observer.adapter.ts";
import { bootStreamDaemon, isPidAlive, waitForPidFile, waitForSettled } from "./_stream-driver-world.ts";
import { buildLateArmingSpec } from "./_stream-queue-specs.ts";
import { retireRunStreams, runSerializedStreamPoll } from "./stream-driver.ts";

const lineOf = (event: string): string => `${JSON.stringify({ event, id: "a" })}\n`;

const LINGER = "setInterval(() => {}, 1000);";
const GATE_HOLD_MS = 20;
const GATE_SHORT_MS = 10;
const POLL_DEADLINE_MS = 5000;

/** Runs the late-arming program over a producer that writes `lines` at once and then does `ending`. */
async function runOver(
  lines: string,
  ending: string,
): Promise<{ shown: JsonValue; replayed: unknown; isProducerAlive: boolean }> {
  using ws = replayDirectory();
  const producerPath = `${ws.path}/producer.mjs`;
  const pidPath = `${ws.path}/producer.pid`;
  await Bun.write(
    producerPath,
    [
      `await Bun.write(${JSON.stringify(pidPath)}, String(process.pid));`,
      `process.stdout.write(${JSON.stringify(lines)});`,
      ending,
    ].join("\n"),
  );
  const workerPath = `${ws.path}/worker.mjs`;
  await Bun.write(workerPath, "process.stdout.write(JSON.stringify({ label: 'unused' }));");
  const place = await plainPlace("private");
  const daemon = await bootStreamDaemon(place);
  try {
    const wf = connectPrograms(`${place.root}/seatd.sock`, { token: daemon.token });
    const id = "late-arming";
    const { plan, objective } = buildLateArmingSpec(ws.path, workerPath, producerPath);
    await wf.run({ id, plan, objective, subject: "jobs" });
    const shown = await waitForSettled(wf, id);
    const isProducerAlive = isPidAlive(await waitForPidFile(pidPath));
    return { shown, replayed: await wf.replay({ id }), isProducerAlive };
  } finally {
    await daemon.close();
    await removePlace(place);
  }
}

test("an event that shares a batch with the start and finds no armed port waits, and is delivered once it is armed", async () => {
  const lines = ["opened", "job.ready", "job.go"].map(lineOf).join("");
  const { shown, replayed, isProducerAlive } = await runOver(lines, LINGER);
  expect(shown).toMatchObject({
    cut: { phase: "closed", disposition: "success", values: { ready: "a" } },
    endpoint: { settled: true },
  });
  expect(replayed).toMatchObject({ phase: "closed", disposition: "success" });
  expect(isProducerAlive).toBe(false);
});

test("a producer that writes something other than NDJSON, or fails, ends the run with its own reason", async () => {
  const garbled = await runOver(`${lineOf("opened")}Epoch 1 done\n`, LINGER);
  expect(garbled.isProducerAlive).toBe(false);
  expect(JSON.stringify(garbled.shown)).toContain("Command stream feed wrote a line that is not JSON");
  const failed = await runOver(lineOf("opened"), `console.error("no such dataset"); process.exitCode = 3;`);
  expect(JSON.stringify(failed.shown)).toContain("Command stream feed exited with code 3: no such dataset");
});

test("runSerializedStreamPoll serializes three same-tick callers and retireRunStreams awaits the active poll", async () => {
  using ws = replayDirectory();
  using store = new WorkflowStore(":memory:");
  const rows = new Endpoints(store);
  const pidPath = `${ws.path}/gated.pid`;
  const scriptPath = `${ws.path}/gated.mjs`;
  await Bun.write(scriptPath, `await Bun.write(${JSON.stringify(pidPath)}, String(process.pid)); ${LINGER}`);
  const capability = cap.stream("gated", {
    source: "command",
    cmd: [process.execPath, scriptPath],
    events: ["ready"],
  });
  const limit = { deadline: Date.now() + POLL_DEADLINE_MS, signal: new AbortController().signal };
  const trace: string[] = [];
  const firstPoll = runSerializedStreamPoll(rows, "gate-run", {
    poll: async (): Promise<never> => {
      trace.push("enter-1");
      await Bun.sleep(GATE_HOLD_MS);
      trace.push("exit-1");
      throw new Error("first poll failed");
    },
  });
  const secondPoll = runSerializedStreamPoll(rows, "gate-run", {
    poll: async (): Promise<string> => {
      trace.push("enter-2");
      await Bun.sleep(GATE_HOLD_MS);
      trace.push("exit-2");
      return "second";
    },
  });
  const thirdPoll = runSerializedStreamPoll(rows, "gate-run", {
    poll: async (): Promise<number> => {
      trace.push("enter-3");
      await pollDaemonStreamBatch(ws.path, { run: "gate-run", capability, store: rows, limit });
      const pid = await waitForPidFile(pidPath);
      await Bun.sleep(GATE_SHORT_MS);
      trace.push("exit-3");
      return pid;
    },
  });
  const retired = retireRunStreams({ rows, store }, "gate-run").then(() => {
    trace.push("retired");
  });
  await expect(firstPoll).rejects.toThrow("first poll failed");
  expect(await secondPoll).toBe("second");
  const pid = await thirdPoll;
  await retired;
  expect(isPidAlive(pid)).toBe(false);
  expect(trace).toEqual(["enter-1", "exit-1", "enter-2", "exit-2", "enter-3", "exit-3", "retired"]);
});
