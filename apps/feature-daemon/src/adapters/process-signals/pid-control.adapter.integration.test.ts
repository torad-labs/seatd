import { describe, expect, test } from "bun:test";
import { ofThisPlatform } from "@seatd/host/_platform-tests";
import { createDarwinProcessFacts } from "@seatd/host/darwin/process-facts.adapter";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import { createPidControl } from "./pid-control.adapter.ts";

/*
 * A pipe seat's process by its pid and its start, against the running kernel: the start is read only for a process
 * this user may signal, and a signal reaches the life it names and no other process given the same pid.
 */

/** The init process, which another user may not signal: never a seat's. */
const INIT_PID = 1;
/** How long a process that was sent nothing is watched for an exit that should not come. */
const UNTOUCHED_MS = 100;
const SECOND_MS = 1000;

function control(): ReturnType<typeof createPidControl> {
  const facts = ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })();
  return createPidControl({ signals: createProcessSignals({ facts }), facts });
}

function sleeper(): Bun.Subprocess {
  return Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

describe("a pipe seat's process, by its pid and start", () => {
  test("a process this user may signal has a start; init has none", async () => {
    expect(await control().startOf(process.pid)).toBeDefined();
    expect(await control().startOf(INIT_PID)).toBeUndefined();
  });

  test("a process is dated no later than it started, to the second; init and a pid no process has are not", async () => {
    // Linux dates a start from its boot, whose fraction of a second it drops as it drops the start's own.
    const earliest = Date.now() - 2 * SECOND_MS;
    await using child = sleeper();
    const spawnedBy = Date.now();
    const startedAt = await control().startedAtMs(child.pid);
    expect(startedAt).toBeGreaterThanOrEqual(earliest);
    expect(startedAt).toBeLessThanOrEqual(spawnedBy);
    child.kill();
    await child.exited;
    expect(await control().startedAtMs(child.pid)).toBeUndefined();
    expect(await control().startedAtMs(INIT_PID)).toBeUndefined();
  });

  test("a stale identity cannot stop the live child, but a matching start can", async () => {
    await using child = sleeper();
    const start = await control().startOf(child.pid);
    if (start === undefined) {
      throw new Error("the child has no start");
    }
    await control().signal({ pid: child.pid, start: `1${start}` }, "SIGTERM");
    const settled = await Promise.race([
      child.exited.then(() => "ended"),
      Bun.sleep(UNTOUCHED_MS).then(() => "running"),
    ]);
    expect(settled).toBe("running");

    await control().signal({ pid: child.pid, start }, "SIGTERM");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(await control().startOf(child.pid)).toBeUndefined();
  });
});
