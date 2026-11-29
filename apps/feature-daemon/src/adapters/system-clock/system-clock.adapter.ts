import type { Clock, TimerId } from "#kernel/clock.port.ts";

/** What `setTimeout` returns on Bun. The clock hands it out as the opaque `TimerId` and reads it back. */
type RuntimeTimer = ReturnType<typeof setTimeout>;

/**
 * A TimerId is opaque outside this file: only the clock that made one reads it back. On Bun a timer
 * is an object, and the handle the clock gives out is that same object.
 */
function isTimerHandle(value: unknown): value is RuntimeTimer & TimerId {
  return typeof value === "object" && value !== null;
}

function toTimerId(timer: RuntimeTimer): TimerId {
  const candidate: unknown = timer;
  if (!isTimerHandle(candidate)) {
    throw new TypeError("setTimeout did not return a timer object");
  }
  return candidate;
}

function toRuntimeTimer(id: TimerId): RuntimeTimer {
  const candidate: unknown = id;
  if (!isTimerHandle(candidate)) {
    throw new TypeError("a timer id is not a timer object");
  }
  return candidate;
}

/**
 * The real `Clock`: `Date.now` for records, `performance.now` for durations, `setTimeout` for timers.
 *
 * `defer` batches. The first call in a turn queues one microtask, and every call before it runs
 * drains in call order within that microtask. A microtask runs after the current synchronous work
 * and before the event loop returns to I/O, so a service that marks a seat dirty on each PTY chunk
 * and defers one flush sees a single flush per turn (10-hot-path-and-performance.md). A callback
 * deferred while a batch runs joins the next batch. One that throws does not stop the rest of its
 * batch; each error is rethrown from a microtask of its own, where it reaches the process's
 * fatal handler like any bug.
 */
export function createSystemClock(): Clock {
  let pending: (() => void)[] = [];

  function flush(): void {
    const batch = pending;
    pending = [];
    const failures: unknown[] = [];
    for (const run of batch) {
      try {
        run();
      } catch (error) {
        failures.push(error);
      }
    }
    for (const error of failures) {
      queueMicrotask(() => {
        throw error;
      });
    }
  }

  return {
    now: () => Date.now(),
    monotonicMs: () => performance.now(),
    setTimer: (ms: number, run: () => void): TimerId => toTimerId(setTimeout(run, ms)),
    clearTimer: (id: TimerId): void => clearTimeout(toRuntimeTimer(id)),
    defer: (run: () => void): void => {
      pending.push(run);
      if (pending.length === 1) {
        queueMicrotask(flush);
      }
    },
  };
}
