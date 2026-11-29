import { describe, expect, test } from "bun:test";
import { createSystemClock } from "./system-clock.adapter.ts";

/** How far a clock reading may be from `Date.now`, which is read right beside it. */
const WALL_TIME_SLACK_MS = 1000;
const MONOTONIC_READINGS = 1000;
const TIMER_DELAY_MS = 30;
/** `setTimeout` may fire a hair early against a separate monotonic reading, so the test allows this much. */
const EARLY_FIRING_SLACK_MS = 5;
/** Long enough that a timer set 10 ms before it would have fired first. */
const LATER_TIMER_DELAY_MS = 40;

/** Resolves on the next macrotask, which is after every microtask queued before it. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function until(predicate: () => boolean): Promise<void> {
  return new Promise((resolve) => {
    const check = (): void => {
      if (predicate()) {
        resolve();
        return;
      }
      setTimeout(check, 1);
    };
    check();
  });
}

interface ChildRun {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}

/** Runs the clock in a child process after `statements`, because bun:test traps an uncaught exception itself. */
async function runChildWith(statements: readonly string[]): Promise<ChildRun> {
  const adapterPath = Bun.fileURLToPath(new URL("./system-clock.adapter.ts", import.meta.url));
  const script = [
    `import { createSystemClock } from ${JSON.stringify(adapterPath)};`,
    "const clock = createSystemClock();",
    ...statements,
  ].join("\n");
  const child = Bun.spawn([process.execPath, "-e", script], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  return { stdout, stderr, exitCode };
}

describe("system clock", () => {
  test("now is wall time in milliseconds", () => {
    const clock = createSystemClock();
    expect(Math.abs(clock.now() - Date.now())).toBeLessThan(WALL_TIME_SLACK_MS);
  });

  test("monotonic time never goes back", () => {
    const clock = createSystemClock();
    let previous = clock.monotonicMs();
    for (let reading = 0; reading < MONOTONIC_READINGS; reading += 1) {
      const next = clock.monotonicMs();
      expect(next).toBeGreaterThanOrEqual(previous);
      previous = next;
    }
  });

  test("a timer fires after its delay", async () => {
    const clock = createSystemClock();
    const startedAt = clock.monotonicMs();
    let firedAt: number | undefined;
    clock.setTimer(TIMER_DELAY_MS, () => {
      firedAt = clock.monotonicMs();
    });
    await until(() => firedAt !== undefined);
    expect((firedAt ?? 0) - startedAt).toBeGreaterThanOrEqual(TIMER_DELAY_MS - EARLY_FIRING_SLACK_MS);
  });

  test("a cleared timer never fires", async () => {
    const clock = createSystemClock();
    let fired = false;
    const id = clock.setTimer(10, () => {
      fired = true;
    });
    clock.clearTimer(id);
    // A later timer fires after the cleared one would have, and both ran on the same loop.
    let hasLaterTimerFired = false;
    clock.setTimer(LATER_TIMER_DELAY_MS, () => {
      hasLaterTimerFired = true;
    });
    await until(() => hasLaterTimerFired);
    expect(fired).toBe(false);
  });
});

describe("system clock, defer", () => {
  test("runs after the current synchronous work", async () => {
    const clock = createSystemClock();
    const order: string[] = [];
    clock.defer(() => order.push("deferred"));
    order.push("synchronous");
    await nextTask();
    expect(order).toEqual(["synchronous", "deferred"]);
  });

  test("runs before the event loop returns to a timer", async () => {
    const clock = createSystemClock();
    const order: string[] = [];
    setTimeout(() => order.push("timer"), 0);
    clock.defer(() => order.push("deferred"));
    await until(() => order.length === 2);
    expect(order).toEqual(["deferred", "timer"]);
  });

  test("runs a turn's callbacks in one batch, in call order", async () => {
    const clock = createSystemClock();
    const order: string[] = [];
    let seenByLaterMicrotask: readonly string[] = [];
    clock.defer(() => order.push("first"));
    clock.defer(() => order.push("second"));
    queueMicrotask(() => {
      seenByLaterMicrotask = [...order];
    });
    clock.defer(() => order.push("third"));
    await nextTask();
    expect(order).toEqual(["first", "second", "third"]);
    // One batch: a microtask queued between the second and third defer still finds all three done.
    expect(seenByLaterMicrotask).toEqual(["first", "second", "third"]);
  });

  test("a callback deferred during a flush runs after the batch it was deferred in", async () => {
    const clock = createSystemClock();
    const order: string[] = [];
    clock.defer(() => {
      order.push("first");
      clock.defer(() => order.push("nested"));
    });
    clock.defer(() => order.push("second"));
    await nextTask();
    expect(order).toEqual(["first", "second", "nested"]);
  });
});

describe("system clock, defer with a callback that throws", () => {
  test("a callback that throws does not stop the rest, and the process sees the error", async () => {
    const { stdout, stderr, exitCode } = await runChildWith([
      'clock.defer(() => console.log("before"));',
      'clock.defer(() => { throw new Error("deferred callback failed"); });',
      'clock.defer(() => console.log("after"));',
    ]);
    expect(stdout).toBe("before\nafter\n");
    expect(stderr).toContain("deferred callback failed");
    expect(exitCode).not.toBe(0);
  });

  test("every callback that throws in one batch reaches the process", async () => {
    const { stdout, stderr, exitCode } = await runChildWith([
      'clock.defer(() => console.log("before"));',
      'clock.defer(() => { throw new Error("first deferred failure"); });',
      'clock.defer(() => { throw new Error("second deferred failure"); });',
      'clock.defer(() => console.log("after"));',
    ]);
    expect(stdout).toBe("before\nafter\n");
    expect(stderr).toContain("first deferred failure");
    expect(stderr).toContain("second deferred failure");
    expect(exitCode).not.toBe(0);
  });
});
