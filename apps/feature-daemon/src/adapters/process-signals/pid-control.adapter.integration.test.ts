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

function control(): ReturnType<typeof createPidControl> {
  return createPidControl({
    signals: createProcessSignals({
      facts: ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })(),
    }),
  });
}

function sleeper(): Bun.Subprocess {
  return Bun.spawn(["sleep", "600"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" });
}

describe("a pipe seat's process, by its pid and start", () => {
  test("a process this user may signal has a start; init and one reaped have none", async () => {
    expect(await control().startOf(process.pid)).toBeDefined();
    expect(await control().startOf(INIT_PID)).toBeUndefined();
    await using child = sleeper();
    child.kill("SIGKILL");
    await child.exited;
    expect(await control().startOf(child.pid)).toBeUndefined();
  });

  test("the signal reaches the life whose start it names", async () => {
    await using child = sleeper();
    const start = await control().startOf(child.pid);
    if (start === undefined) {
      throw new Error("the child has no start");
    }
    await control().signal({ pid: child.pid, start }, "SIGTERM");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });

  test("a process the pid names under another start is sent nothing, and that is no error", async () => {
    await using child = sleeper();
    const start = await control().startOf(child.pid);
    await control().signal({ pid: child.pid, start: `1${start ?? ""}` }, "SIGTERM");
    const settled = await Promise.race([
      child.exited.then(() => "ended"),
      Bun.sleep(UNTOUCHED_MS).then(() => "running"),
    ]);
    expect(settled).toBe("running");
  });
});
