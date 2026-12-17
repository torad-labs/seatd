import { describe, expect, test } from "bun:test";
import { ofThisPlatform } from "../_platform-tests.ts";
import { createDarwinProcessFacts } from "../darwin/process-facts.adapter.ts";
import { createLinuxProcessFacts } from "../linux/process-facts.adapter.ts";
import type { ExactProcess } from "../process-signals.port.ts";
import { parseProcessStart } from "../process-start.ts";
import { createProcessSignals } from "./process-signals.adapter.ts";

/*
 * Presence and signals against the running kernel: a life of a pid is alive only while that very life runs; a life
 * the pid no longer is, whatever has the number now, is gone and is never signalled; and a number the host cannot
 * answer for is unknown, never gone.
 */

/** A pid no kernel gives a process: one past what `pid_t` holds. */
const PAST_LARGEST_PID = 2_147_483_648;
/** The first process, which this user may not signal. */
const INIT_PID = 1;
/** How long a process that was sent nothing is watched for an exit that should not come. */
const UNTOUCHED_MS = 100;

function signals(): ReturnType<typeof createProcessSignals> {
  const facts = ofThisPlatform({ linux: createLinuxProcessFacts, darwin: createDarwinProcessFacts })();
  return createProcessSignals({ facts });
}

/** A child that sleeps until it is ended, in a session (and so a group) of its own when `isDetached`. */
function sleeper(options: { readonly isDetached: boolean } = { isDetached: false }): Bun.Subprocess {
  const child = Bun.spawn(["sleep", "600"], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
    detached: options.isDetached,
  });
  return child;
}

function lifeOf(pid: number): ExactProcess {
  const read = signals().lifeOf(pid);
  if (read.kind !== "known") {
    throw new Error(`process ${pid} has no life to read: ${read.kind}`);
  }
  return read.value;
}

/** The same pid, named by a start no life of it has had: what a record of an earlier life of the number holds. */
function earlierLifeOf(life: ExactProcess): ExactProcess {
  const start = parseProcessStart(`1${life.start}`);
  if (start === undefined) {
    throw new Error("no earlier start");
  }
  return { pid: life.pid, start };
}

describe("whether a life of a pid is still there", () => {
  test("this process is alive, by its own start", () => {
    expect(signals().presenceOf(lifeOf(process.pid))).toBe("alive");
  });

  test("a child that ended and was reaped is gone, by its life or by its pid", async () => {
    await using child = sleeper();
    const life = lifeOf(child.pid);
    child.kill("SIGKILL");
    await child.exited;
    expect(signals().presenceOf(life)).toBe("gone");
    expect(signals().presenceOf({ pid: child.pid })).toBe("gone");
    expect(signals().lifeOf(child.pid)).toEqual({ kind: "absent" });
  });

  test("a running process named by another life's start is gone: the number is not the life", async () => {
    await using child = sleeper();
    expect(signals().presenceOf(earlierLifeOf(lifeOf(child.pid)))).toBe("gone");
  });

  test("a running process named by its pid alone is unknown, never alive", async () => {
    await using child = sleeper();
    expect(signals().presenceOf({ pid: child.pid })).toBe("unknown");
  });

  test("a process this user may not signal has no life to act on, and its pid alone is unknown", () => {
    expect(signals().lifeOf(INIT_PID).kind).toBe("unreadable");
    expect(signals().presenceOf({ pid: INIT_PID })).toBe("unknown");
  });

  test("a number no process can have is unknown, never gone", () => {
    expect(signals().presenceOf({ pid: PAST_LARGEST_PID })).toBe("unknown");
    expect(signals().presenceOf({ pid: 0 })).toBe("unknown");
    expect(signals().lifeOf(PAST_LARGEST_PID).kind).toBe("unreadable");
    expect(signals().groupPresenceOf(PAST_LARGEST_PID)).toBe("unknown");
  });
});

describe("a signal reaches the life it names and nothing else", () => {
  test("the life that runs is sent the signal, and ends by it", async () => {
    await using child = sleeper();
    expect(signals().signal(lifeOf(child.pid), "SIGTERM")).toBe("sent");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });

  test("a process that has the number under another start is sent nothing", async () => {
    await using child = sleeper();
    expect(signals().signal(earlierLifeOf(lifeOf(child.pid)), "SIGTERM")).toBe("gone");
    const settled = await Promise.race([
      child.exited.then(() => "ended"),
      Bun.sleep(UNTOUCHED_MS).then(() => "running"),
    ]);
    expect(settled).toBe("running");
  });

  test("a life that ended is sent nothing", async () => {
    await using child = sleeper();
    const life = lifeOf(child.pid);
    child.kill("SIGKILL");
    await child.exited;
    expect(signals().signal(life, "SIGTERM")).toBe("gone");
  });
});

describe("a process group, by a life in it", () => {
  test("the group of a life in it is signalled while that life is in it, and is gone once it ends", async () => {
    await using child = sleeper({ isDetached: true });
    const life = lifeOf(child.pid);
    expect(signals().groupPresenceOf(child.pid)).toBe("known");
    expect(signals().signalGroupOf(life, { pgid: child.pid, signal: "SIGTERM" })).toBe("sent");
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(signals().groupPresenceOf(child.pid)).toBe("gone");
    expect(signals().signalGroupOf(life, { pgid: child.pid, signal: "SIGTERM" })).toBe("gone");
  });

  test("a life that is not in the group named is refused, and the group is sent nothing", async () => {
    await using child = sleeper({ isDetached: true });
    expect(signals().signalGroupOf(lifeOf(process.pid), { pgid: child.pid, signal: "SIGTERM" })).toBe(
      "refused",
    );
    const settled = await Promise.race([
      child.exited.then(() => "ended"),
      Bun.sleep(UNTOUCHED_MS).then(() => "running"),
    ]);
    expect(settled).toBe("running");
  });

  test("a child's group is signalled until the child is reaped, and never after", async () => {
    await using child = sleeper({ isDetached: true });
    expect(signals().signalChildGroup(child, "SIGTERM")).toBe("sent");
    await child.exited;
    expect(signals().signalChildGroup(child, "SIGTERM")).toBe("gone");
  });
});
