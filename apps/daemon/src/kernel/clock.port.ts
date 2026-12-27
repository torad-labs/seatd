declare const timerIdBrand: unique symbol;

/** An opaque handle to a timer the clock set. Only the clock that made it can read it. */
export interface TimerId {
  readonly [timerIdBrand]: "TimerId";
}

/**
 * Time and scheduling. Features never read `Date` or call `setTimeout`; they ask this port, and
 * tests drive it by hand (04-dependency-injection.md).
 */
export interface Clock {
  /** Wall time in ms since the epoch, for records. */
  now(): number;
  /** A clock that never goes back, in ms, for deadlines and durations. */
  monotonicMs(): number;
  setTimer(ms: number, run: () => void): TimerId;
  clearTimer(id: TimerId): void;
  /** Runs after the current synchronous work, before I/O. */
  defer(run: () => void): void;
}
