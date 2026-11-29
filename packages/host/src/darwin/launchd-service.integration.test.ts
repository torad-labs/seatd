import { describe, expect, test } from "../_darwin-tests.ts";
import { testsOn } from "../_platform-tests.ts";
import { hostServiceContract } from "../host-service.contract.ts";
import { launchdWorld } from "./_launchd-world.ts";

/*
 * launchd's service on a real Mac: the suite, each service in a process of its own with a launchd job's variables and
 * the kernel's alarm, and what only the alarm can get wrong, a held main thread.
 */

testsOn("darwin", () => {
  hostServiceContract("macOS, under launchd, over the kernel alarm", launchdWorld);
});

const TWO_SECONDS_MS = 2000;
/** Milestone 12's acceptance: a process armed at 2 s whose main thread is held is dead in under 3 s. */
const DEAD_BY_MS = 3000;
const HOLD_LONG_MS = 20_000;
/** A process that told the stop is still alive this long after it began to hold. */
const ALIVE_AT_MS = 5000;
/** Room for the 5 s look and the process's start, past bun's default of 5 s. */
const ALIVE_CASE_TIMEOUT_MS = 10_000;

describe("launchd's service: a held main thread", () => {
  test("a job armed at 2 s whose main thread is held is ended by SIGALRM in under 3 s", async () => {
    const world = launchdWorld();
    try {
      const job = world.managedProcess(TWO_SECONDS_MS);
      expect((await job.service.ready()).ok).toBe(true);
      const armedAt = Date.now();
      await job.hold(HOLD_LONG_MS);
      const ended = await job.ended();
      expect(ended.signal).toBe("SIGALRM");
      expect(ended.at - armedAt).toBeLessThan(DEAD_BY_MS);
    } finally {
      world.end();
    }
  });

  test(
    "a job that told its stop and then holds its main thread is alive at 5 s",
    async () => {
      const world = launchdWorld();
      try {
        const job = world.managedProcess(TWO_SECONDS_MS);
        expect((await job.service.ready()).ok).toBe(true);
        expect((await job.service.heartbeat()).ok).toBe(true);
        expect((await job.service.stopping()).ok).toBe(true);
        await job.hold(ALIVE_AT_MS + TWO_SECONDS_MS);
        const ended = await Promise.race([job.ended(), Bun.sleep(ALIVE_AT_MS).then(() => "alive")]);
        expect(ended).toBe("alive");
      } finally {
        world.end();
      }
    },
    ALIVE_CASE_TIMEOUT_MS,
  );
});
