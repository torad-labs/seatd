import { expect, test } from "bun:test";
import type { MemoryProcess } from "#features/seats/seat-launcher.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  alpha,
  beta,
  CODEX_IN_SHARED,
  FIRST_START_MS,
  rig,
  specOf,
  started,
} from "./_seat-process-log-rig.ts";

test("a seat's launch environment is its latest running process's, never an exited run's or another seat's", async () => {
  const { log, launcher, exit } = rig();
  const launchedWith = async (seat: SeatName, run: string): Promise<MemoryProcess> => {
    await log.launcher.spawn({ ...specOf(CODEX_IN_SHARED), env: { run } });
    const process = launcher.processes.at(-1);
    if (process === undefined) {
      throw new Error("the memory launcher refused a test spawn");
    }
    log.episodes.open(started(seat, { pid: process.pid, startedAt: FIRST_START_MS }));
    return process;
  };
  const first = await launchedWith(alpha, "first");
  expect(log.environmentOf(alpha)).toEqual({ run: "first" });
  await exit(first);
  expect(log.environmentOf(alpha)).toBeUndefined();

  await launchedWith(alpha, "second");
  await launchedWith(beta, "other");
  expect(log.environmentOf(alpha)).toEqual({ run: "second" });
  expect(log.environmentOf(beta)).toEqual({ run: "other" });
  // An episode can end while its process runs on, so the seat's next run may start beside it.
  await launchedWith(alpha, "third");
  expect(log.environmentOf(alpha)).toEqual({ run: "third" });
});
