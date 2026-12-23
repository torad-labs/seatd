import { describe, expect, test } from "bun:test";
import { createSystemClock } from "./system-clock.adapter.ts";

/** How far a clock reading may be from `Date.now`, which is read right beside it. */
const WALL_TIME_SLACK_MS = 1000;
const MONOTONIC_READINGS = 1000;
/** `setTimeout` may fire a hair early against a separate monotonic reading, so the test allows this much. */
const EARLY_FIRING_SLACK_MS = 5;
/** Long enough that a timer set 10 ms before it would have fired first. */
const LATER_TIMER_DELAY_MS = 40;

/** Resolves on the next macrotask, which is after every microtask queued before it. */
function nextTask(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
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
  test("reports wall time and nondecreasing monotonic time", () => {
    const clock = createSystemClock();
    expect(Math.abs(clock.now() - Date.now())).toBeLessThan(WALL_TIME_SLACK_MS);
    let previous = clock.monotonicMs();
    for (let reading = 0; reading < MONOTONIC_READINGS; reading += 1) {
      const next = clock.monotonicMs();
      expect(next).toBeGreaterThanOrEqual(previous);
      previous = next;
    }
  });

  test("the later timer fires after its delay and the cleared timer never fires", async () => {
    const clock = createSystemClock();
    let fired = false;
    const id = clock.setTimer(10, () => {
      fired = true;
    });
    clock.clearTimer(id);
    const startedAt = clock.monotonicMs();
    const firedAt = await new Promise<number>((resolve) => {
      clock.setTimer(LATER_TIMER_DELAY_MS, () => resolve(clock.monotonicMs()));
    });
    expect(firedAt - startedAt).toBeGreaterThanOrEqual(LATER_TIMER_DELAY_MS - EARLY_FIRING_SLACK_MS);
    expect(fired).toBe(false);
  });
});

describe("system clock, defer", () => {
  test("one ordered batch precedes the next microtask, nested work follows it, all before timers", async () => {
    const clock = createSystemClock();
    const order: string[] = [];
    const timer = nextTask().then(() => order.push("timer"));
    clock.defer(() => {
      order.push("first");
      clock.defer(() => order.push("nested"));
    });
    // A separate microtask between calls cannot split a batch, and must not see the nested work yet.
    queueMicrotask(() => order.push("between"));
    clock.defer(() => order.push("second"));
    order.push("synchronous");
    await timer;
    expect(order).toEqual(["synchronous", "first", "second", "between", "nested", "timer"]);
  });
});

// The host's microtask scheduler is writable. Drive just this clock edge synchronously to observe
// the rethrown error without sending an uncaught exception through bun:test.
declare let queueMicrotask: (run: () => void) => void;

describe("system clock, defer with a callback that throws", () => {
  test("a failed batch schedules nested work before reporting the original error", () => {
    const clock = createSystemClock();
    const failure = new Error("failed callback");
    const events: unknown[] = [];
    const schedule = queueMicrotask;
    const tasks: (() => void)[] = [];
    try {
      queueMicrotask = (run: () => void): void => {
        tasks.push(run);
      };
      clock.defer(() => {
        clock.defer(() => events.push("nested"));
        throw failure;
      });
      clock.defer(() => events.push("rest of batch"));
      for (const task of tasks) {
        try {
          task();
        } catch (error) {
          events.push(error);
        }
      }
    } finally {
      queueMicrotask = schedule;
    }
    expect(events).toEqual(["rest of batch", "nested", failure]);
    expect(events.at(-1)).toBe(failure);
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
