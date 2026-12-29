import { expect, test } from "bun:test";
import { readProcStart } from "../composition/platform.ts";
import { createSessionMapStore } from "./acp-files.adapter.ts";
import { runSequentialWatchLoop } from "./agy-mirror.service.ts";
import { readActiveOwnedSessions, readAgyToClaudeMap } from "./agy-mirror-ownership.adapter.ts";

/*
 * Integration test for `agy-mirror-ownership.adapter.ts`: verifies active ownership checks resolve Desktop's
 * `<pid>.json` `sessionId` through `acp-map-<sessionId>.json -> agySessionId`, rejects stale PID-reused
 * records, builds persistent reverse maps from `acp-map-*.json`, and keeps watch passes sequential.
 */

const EXPECTED_LOOP_PASSES = 3;

test("resolves active session ids through acp-map and ignores stale records with mismatched procStart", async () => {
  const sessionsDir = `/tmp/seatd-mirror-own-${crypto.randomUUID()}`;
  try {
    const realProcStart = await readProcStart(process.pid);
    const sessionMap = createSessionMapStore(sessionsDir);
    await sessionMap.write("desktop-custom-1", { agySessionId: "agy-mapped-99", lastSyncedUuid: null });

    await Bun.write(
      `${sessionsDir}/${process.pid}.json`,
      JSON.stringify({ pid: process.pid, sessionId: "desktop-custom-1", procStart: realProcStart }),
    );
    const owned = await readActiveOwnedSessions(sessionsDir, sessionMap);
    expect(owned.has("desktop-custom-1")).toBe(true);
    expect(owned.has("agy-mapped-99")).toBe(true);

    await Bun.write(
      `${sessionsDir}/${process.pid}.json`,
      JSON.stringify({
        pid: process.pid,
        sessionId: "stale-reused-pid",
        procStart: `${realProcStart ?? "1"}9`,
      }),
    );
    const afterReuse = await readActiveOwnedSessions(sessionsDir, sessionMap);
    expect(afterReuse.has("stale-reused-pid")).toBe(false);

    const reverseMap = await readAgyToClaudeMap(sessionsDir);
    expect(reverseMap.get("agy-mapped-99")).toBe("desktop-custom-1");
  } finally {
    await Bun.$`rm -rf ${sessionsDir}`.quiet();
  }
});

test("runSequentialWatchLoop never overlaps passes and survives pass errors", async () => {
  let active = 0;
  let maxConcurrent = 0;
  let runs = 0;
  const errors: string[] = [];
  await runSequentialWatchLoop({
    shouldContinue: (): boolean => runs < EXPECTED_LOOP_PASSES,
    runPass: async (): Promise<void> => {
      active += 1;
      maxConcurrent = Math.max(maxConcurrent, active);
      runs += 1;
      await Promise.resolve();
      active -= 1;
      if (runs === 2) {
        throw new Error("transient io error");
      }
    },
    sleep: (): Promise<void> => Promise.resolve(),
    onError: (error: unknown): void => {
      errors.push(String(error));
    },
  });
  expect(runs).toBe(EXPECTED_LOOP_PASSES);
  expect(maxConcurrent).toBe(1);
  expect(errors).toEqual(["Error: transient io error"]);
});
