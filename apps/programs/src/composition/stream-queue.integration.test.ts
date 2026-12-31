import { expect, test } from "bun:test";
import { connectPrograms } from "@seatd/client/program-client";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import { plainPlace, removePlace } from "../../../daemon/e2e/_plain-daemon.ts";
import { replayDirectory } from "../adapters/host-files/program-files.adapter.ts";
import { bootStreamDaemon, isPidAlive, waitForPidFile, waitForSettled } from "./_stream-driver-world.ts";
import { buildLateArmingSpec } from "./_stream-queue-specs.ts";

const lineOf = (event: string): string => `${JSON.stringify({ event, id: "a" })}\n`;

const LINGER = "setInterval(() => {}, 1000);";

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
