import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { LogFields, Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { MessagingService } from "./messaging.service.ts";

/** First retry for an unreadable row. Healthy seats have no periodic scan. */
const RETRY_MS = 1000;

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
  readonly retries: Map<SeatName | undefined, TimerId>;
  dispatch: TimerId | undefined;
  readonly pending: Set<SeatName>;
  unsubscribe: (() => void) | undefined;
  readonly cycles: Set<Promise<void>>;
  isStopped: boolean;
  readonly failures: Map<SeatName | undefined, number>;
}

interface MessagingPump {
  /** Settles with every look in flight, and at once when none is. */
  settled(): Promise<void>;
  arm(): void;
  stop(): void;
}

function pumpDelayMs(consecutiveFailures: number): number {
  return Math.min(RETRY_MS * 2 ** consecutiveFailures, MESSAGING_PUMP_MAX_BACKOFF_MS);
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

/** Only the initial discovery or a failure to enumerate the store needs another full read.
 * Later failures retain their recipient. No redraw spends a store retry early. */
function retry(
  deps: MessagingPumpDeps,
  state: PumpState,
  failure: {
    readonly recipient: SeatName | undefined;
    readonly error: unknown;
  },
): void {
  const { recipient, error } = failure;
  if (state.isStopped) {
    deps.logger.warn("messaging pump ended with an error during teardown", pumpFailureFields(error));
    return;
  }
  if (state.retries.has(recipient)) {
    return;
  }
  const next = nextPumpLook(state.failures.get(recipient) ?? 0, error);
  deps.logger.error("messaging pump cycle failed; looking again later", {
    ...pumpFailureFields(error),
    ...next,
    recipient,
  });
  state.failures.set(recipient, next.consecutiveFailures);
  state.retries.set(
    recipient,
    deps.clock.setTimer(next.retryInMs, (): void => {
      state.retries.delete(recipient);
      if (state.isStopped || !deps.isReady()) {
        return;
      }
      if (recipient === undefined) {
        state.pending.clear();
      } else {
        state.pending.delete(recipient);
      }
      runPumpCycle(deps, state, recipient);
    }),
  );
}

function runPumpCycle(deps: MessagingPumpDeps, state: PumpState, recipient?: SeatName): void {
  const cycle = deps.messaging
    .pump(recipient)
    .then(
      (): void => {
        if (!state.retries.has(recipient)) {
          state.failures.delete(recipient);
        }
      },
      (error: unknown): void => retry(deps, state, { recipient, error }),
    )
    .finally((): void => {
      state.cycles.delete(cycle);
    });
  state.cycles.add(cycle);
}

/** A hint can come inside a surrounding Done transaction. Never read or type until it has unwound.
 * Detach the batch before starting any lane: a new hint always owns another turn. */
function wake(deps: MessagingPumpDeps, state: PumpState, seat: SeatName): void {
  if (state.retries.has(seat)) {
    return;
  }
  state.pending.add(seat);
  scheduleDispatch(deps, state);
}

/** Whether the whole store could not be read and waits to be read again. */
function isStoreFailing(state: PumpState): boolean {
  return state.retries.has(undefined) && (state.failures.get(undefined) ?? 0) > 0;
}

function scheduleDispatch(deps: MessagingPumpDeps, state: PumpState): void {
  if (state.dispatch !== undefined || isStoreFailing(state)) {
    return;
  }
  state.dispatch = deps.clock.setTimer(0, (): void => {
    state.dispatch = undefined;
    if (isStoreFailing(state)) {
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
    retries: new Map(),
    dispatch: undefined,
    pending: new Set(),
    unsubscribe: undefined,
    cycles: new Set<Promise<void>>(),
    isStopped: false,
    failures: new Map(),
  };
  return {
    settled: (): Promise<void> => Promise.all(state.cycles).then((): void => undefined),
    arm: (): void => {
      if (state.isStopped || state.unsubscribe) {
        return;
      }
      state.unsubscribe = deps.messaging.onWork((seat) => wake(deps, state, seat));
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
      for (const timer of state.retries.values()) {
        deps.clock.clearTimer(timer);
      }
      state.retries.clear();
    },
  };
}

export type { MessagingPump, MessagingPumpDeps };
export { createMessagingPump, nextPumpLook, pumpFailureFields };
