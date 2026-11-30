import type { Clock, TimerId } from "./clock.port.ts";

interface PendingTimer {
  readonly id: TimerId;
  readonly serial: number;
  readonly dueAt: number;
  run(): void;
}

interface ClockState {
  nowMs: number;
  serial: number;
  timers: PendingTimer[];
  deferred: (() => void)[];
  isMicrotaskScheduled: boolean;
}

interface ManualClockOptions {
  readonly startMs?: number;
  readonly startedAt?: number;
}

const NO_DEADLINE: number = Number.POSITIVE_INFINITY;

const issuedTimerIds = new WeakSet<object>();

function isIssuedTimerId(candidate: object): candidate is TimerId {
  return issuedTimerIds.has(candidate);
}

/** An id only this module's clocks make: the set of issued ones is what says an object is a `TimerId`. */
function issueTimerId(): TimerId {
  const timerId = {};
  issuedTimerIds.add(timerId);
  if (!isIssuedTimerId(timerId)) {
    throw new Error("a timer handle was not recorded as issued");
  }
  return timerId;
}

function resolveStart(arg: number | ManualClockOptions | undefined): number {
  if (arg === undefined) {
    return 0;
  }
  if (typeof arg === "number") {
    return arg;
  }
  if (arg.startMs !== undefined) {
    return arg.startMs;
  }
  if (arg.startedAt !== undefined) {
    return arg.startedAt;
  }
  return 0;
}

function drainDeferred(state: ClockState): void {
  state.isMicrotaskScheduled = false;
  while (state.deferred.length > 0) {
    const draining = state.deferred;
    state.deferred = [];
    for (const run of draining) {
      run();
    }
  }
}

function scheduleDeferredMicrotask(state: ClockState): void {
  if (state.isMicrotaskScheduled) {
    return;
  }
  state.isMicrotaskScheduled = true;
  void Promise.resolve()
    .then((): void => {
      drainDeferred(state);
    })
    .catch((error: unknown): void => {
      state.isMicrotaskScheduled = false;
      reportError(error);
    });
}

function setTimer(state: ClockState, ms: number, run: () => void): TimerId {
  state.serial += 1;
  const id = issueTimerId();
  state.timers.push({ id, serial: state.serial, dueAt: state.nowMs + Math.max(0, ms), run });
  return id;
}

function clearTimer(state: ClockState, id: TimerId): void {
  state.timers = state.timers.filter((timer) => timer.id !== id);
}

function isEarlier(candidate: PendingTimer, current: PendingTimer): boolean {
  return (
    candidate.dueAt < current.dueAt ||
    (candidate.dueAt === current.dueAt && candidate.serial < current.serial)
  );
}

/** The timer due first, by due time and then by the order it was set, among those due by `target`. */
function earliestTimerDueBy(state: ClockState, target: number): PendingTimer | undefined {
  let earliest: PendingTimer | undefined;
  for (const timer of state.timers) {
    if (timer.dueAt <= target && (earliest === undefined || isEarlier(timer, earliest))) {
      earliest = timer;
    }
  }
  return earliest;
}

function removeTimer(state: ClockState, timer: PendingTimer): void {
  state.timers = state.timers.filter((pending) => pending.serial !== timer.serial);
}

function advance(state: ClockState, ms: number): void {
  const target = state.nowMs + ms;
  let earliest = earliestTimerDueBy(state, target);
  while (earliest !== undefined) {
    removeTimer(state, earliest);
    state.nowMs = earliest.dueAt;
    earliest.run();
    earliest = earliestTimerDueBy(state, target);
  }
  state.nowMs = target;
}

function runNextTimer(state: ClockState): boolean {
  if (state.deferred.length > 0) {
    drainDeferred(state);
    return true;
  }
  const earliest = earliestTimerDueBy(state, NO_DEADLINE);
  if (earliest === undefined) {
    return false;
  }
  removeTimer(state, earliest);
  state.nowMs = Math.max(state.nowMs, earliest.dueAt);
  earliest.run();
  return true;
}

export interface ManualClock extends Clock {
  advance(ms: number): void;
  advanceBy(ms: number): void;
  runNextTimer(): boolean;
  runDeferred(): void;
  readonly pendingTimers: number;
  readonly pendingDeferred: number;
}

export function createManualClock(startOrOptions?: number | ManualClockOptions): ManualClock {
  const state: ClockState = {
    nowMs: resolveStart(startOrOptions),
    serial: 0,
    timers: [],
    deferred: [],
    isMicrotaskScheduled: false,
  };

  return {
    now: (): number => state.nowMs,
    monotonicMs: (): number => state.nowMs,
    setTimer: (ms: number, run: () => void): TimerId => setTimer(state, ms, run),
    clearTimer: (id: TimerId): void => {
      clearTimer(state, id);
    },
    defer: (run: () => void): void => {
      state.deferred.push(run);
      scheduleDeferredMicrotask(state);
    },
    advance: (ms: number): void => {
      advance(state, ms);
    },
    advanceBy: (ms: number): void => {
      advance(state, ms);
    },
    runNextTimer: (): boolean => runNextTimer(state),
    runDeferred: (): void => {
      drainDeferred(state);
    },
    get pendingTimers(): number {
      return state.timers.length;
    },
    get pendingDeferred(): number {
      return state.deferred.length;
    },
  };
}
