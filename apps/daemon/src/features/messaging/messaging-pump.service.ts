import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { LogFields, Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { MessagingService } from "./messaging.service.ts";

/** How often the messaging pump looks at the outbox (docs/cli-reference.md section 4.2). */
const MESSAGING_PUMP_INTERVAL_MS = 1000;

/**
 * The longest the pump waits before it looks again while its cycles keep failing. The wait doubles
 * from the interval, so a persistent fault logs a few lines a minute, and a row that cannot advance
 * never slows the healthy ones by more than this.
 */
const MESSAGING_PUMP_MAX_BACKOFF_MS = 10_000;

/** How many of a failed cycle's row errors the log line names; the count says how many there were. */
const MAX_LOGGED_PUMP_CAUSES = 5;

interface MessagingPumpDeps {
  readonly messaging: Pick<MessagingService, "pump" | "onWork">;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Whether the daemon serves, which is the only time the pump looks at the outbox. */
  isReady(): boolean;
}

interface PumpState {
  timer: TimerId | undefined;
  dispatch: TimerId | undefined;
  readonly pending: Set<SeatName>;
  unsubscribe: (() => void) | undefined;
  readonly cycles: Set<Promise<void>>;
  isStopped: boolean;
  failures: number;
}

interface MessagingPump {
  /** Settles with every look in flight, and at once when none is. */
  settled(): Promise<void>;
  arm(): void;
  stop(): void;
}

function pumpDelayMs(consecutiveFailures: number): number {
  return Math.min(MESSAGING_PUMP_INTERVAL_MS * 2 ** consecutiveFailures, MESSAGING_PUMP_MAX_BACKOFF_MS);
}

function pumpFailureFields(pumpError: unknown): LogFields {
  if (pumpError instanceof AggregateError) {
    return { error: pumpError, causes: pumpError.errors.slice(0, MAX_LOGGED_PUMP_CAUSES) };
  }
  return { error: pumpError, causes: [] };
}

function nextPumpLook(
  previousFailures: number,
  pumpError: unknown,
): { readonly consecutiveFailures: number; readonly retryInMs: number } {
  let consecutiveFailures = previousFailures + 1;
  if (pumpError instanceof AggregateError) {
    consecutiveFailures = 0;
  }
  return { consecutiveFailures, retryInMs: pumpDelayMs(consecutiveFailures) };
}

/**
 * Notes how many looks in a row could not read the outbox. The next look is armed already, so a change of that count
 * arms it anew, further off or back at the interval.
 */
function countFailures(deps: MessagingPumpDeps, state: PumpState, failures: number): void {
  if (failures === state.failures) {
    return;
  }
  state.failures = failures;
  if (state.timer !== undefined) {
    deps.clock.clearTimer(state.timer);
    state.timer = undefined;
  }
  armPump(deps, state);
  if (failures === 0 && state.pending.size > 0 && !state.isStopped) {
    scheduleDispatch(deps, state);
  }
}

function notePumpFailure(deps: MessagingPumpDeps, state: PumpState, pumpError: unknown): void {
  if (state.isStopped) {
    deps.logger.warn("messaging pump ended with an error during teardown", pumpFailureFields(pumpError));
    return;
  }
  const next = nextPumpLook(state.failures, pumpError);
  countFailures(deps, state, next.consecutiveFailures);
  deps.logger.error("messaging pump cycle failed; looking again later", {
    ...pumpFailureFields(pumpError),
    ...next,
  });
}

function runPumpCycle(deps: MessagingPumpDeps, state: PumpState, recipient?: SeatName): void {
  const cycle = deps.messaging.pump(recipient).then(
    (): void => countFailures(deps, state, 0),
    (pumpError: unknown): void => notePumpFailure(deps, state, pumpError),
  );
  const tracked = cycle
    .catch((error: unknown): void => {
      deps.logger.error("messaging pump cycle handler failed unexpectedly", { error });
    })
    .finally((): void => {
      state.cycles.delete(tracked);
    });
  state.cycles.add(tracked);
  void tracked.catch((error: unknown): void => {
    deps.logger.error("messaging pump cycle cleanup failed unexpectedly", { error });
  });
}

/**
 * Arms the next look. A look does not wait for the one before it, which lasts as long as its slowest seat: a lane still
 * being driven keeps its rows, and every other seat's go on.
 */
function armPump(deps: MessagingPumpDeps, state: PumpState): void {
  if (state.isStopped || state.timer !== undefined) {
    return;
  }
  state.timer = deps.clock.setTimer(pumpDelayMs(state.failures), (): void => {
    state.timer = undefined;
    armPump(deps, state);
    if (deps.isReady()) {
      state.pending.clear();
      runPumpCycle(deps, state);
    }
  });
}

/** A hint can come inside a surrounding Done transaction. Never read or type until it has unwound.
 * Detach the batch before starting any lane: a new hint always owns another turn. */
function wake(deps: MessagingPumpDeps, state: PumpState, seat: SeatName): void {
  state.pending.add(seat);
  scheduleDispatch(deps, state);
}

function scheduleDispatch(deps: MessagingPumpDeps, state: PumpState): void {
  if (state.dispatch !== undefined || state.failures > 0) {
    return;
  }
  state.dispatch = deps.clock.setTimer(0, (): void => {
    state.dispatch = undefined;
    if (state.failures > 0) {
      return;
    }
    const batch = [...state.pending];
    state.pending.clear();
    if (deps.isReady() && !state.isStopped) {
      for (const recipient of batch) {
        runPumpCycle(deps, state, recipient);
      }
    }
  });
}

function createMessagingPump(deps: MessagingPumpDeps): MessagingPump {
  const state: PumpState = {
    timer: undefined,
    dispatch: undefined,
    pending: new Set(),
    unsubscribe: undefined,
    cycles: new Set<Promise<void>>(),
    isStopped: false,
    failures: 0,
  };
  return {
    settled: (): Promise<void> => Promise.all(state.cycles).then((): void => undefined),
    arm: (): void => {
      if (state.isStopped || state.unsubscribe) {
        return;
      }
      state.unsubscribe = deps.messaging.onWork((seat) => wake(deps, state, seat));
      armPump(deps, state);
      if (deps.isReady()) {
        runPumpCycle(deps, state);
      }
    },
    stop: (): void => {
      state.isStopped = true;
      state.unsubscribe?.();
      state.pending.clear();
      if (state.dispatch !== undefined) {
        deps.clock.clearTimer(state.dispatch);
      }
      if (state.timer !== undefined) {
        deps.clock.clearTimer(state.timer);
        state.timer = undefined;
      }
    },
  };
}

export type { MessagingPump, MessagingPumpDeps };
export { createMessagingPump, nextPumpLook, pumpFailureFields };
