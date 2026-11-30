import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { LogFields, Logger } from "#kernel/logger.port.ts";
import type { MessagingService } from "./messaging.service.ts";

/** How often the messaging pump looks at the outbox (15-fleet-commands.md section 4.2). */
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
  readonly messaging: Pick<MessagingService, "pump">;
  readonly clock: Clock;
  readonly logger: Logger;
  /** Whether the daemon serves, which is the only time the pump looks at the outbox. */
  isReady(): boolean;
}

interface PumpState {
  timer: TimerId | undefined;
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

function notePumpFailure(deps: MessagingPumpDeps, state: PumpState, pumpError: unknown): void {
  if (state.isStopped) {
    deps.logger.warn("messaging pump ended with an error during teardown", pumpFailureFields(pumpError));
    return;
  }
  const next = nextPumpLook(state.failures, pumpError);
  state.failures = next.consecutiveFailures;
  deps.logger.error("messaging pump cycle failed; looking again later", {
    ...pumpFailureFields(pumpError),
    ...next,
  });
}

function runPumpCycle(deps: MessagingPumpDeps, state: PumpState): void {
  const cycle = deps.messaging.pump().then(
    (): void => {
      state.failures = 0;
    },
    (pumpError: unknown): void => notePumpFailure(deps, state, pumpError),
  );
  const tracked = cycle
    .catch((error: unknown): void => {
      deps.logger.error("messaging pump cycle handler failed unexpectedly", { error });
    })
    .finally((): void => {
      state.cycles.delete(tracked);
      armPump(deps, state);
    });
  state.cycles.add(tracked);
  void tracked.catch((error: unknown): void => {
    deps.logger.error("messaging pump cycle cleanup failed unexpectedly", { error });
  });
}

function armPump(deps: MessagingPumpDeps, state: PumpState): void {
  if (state.isStopped || state.timer !== undefined || state.cycles.size > 0) {
    return;
  }
  state.timer = deps.clock.setTimer(pumpDelayMs(state.failures), (): void => {
    state.timer = undefined;
    if (!deps.isReady()) {
      armPump(deps, state);
      return;
    }
    runPumpCycle(deps, state);
  });
}

function createMessagingPump(deps: MessagingPumpDeps): MessagingPump {
  const state: PumpState = {
    timer: undefined,
    cycles: new Set<Promise<void>>(),
    isStopped: false,
    failures: 0,
  };
  return {
    settled: (): Promise<void> => Promise.all(state.cycles).then((): void => undefined),
    arm: (): void => armPump(deps, state),
    stop: (): void => {
      state.isStopped = true;
      if (state.timer !== undefined) {
        deps.clock.clearTimer(state.timer);
        state.timer = undefined;
      }
    },
  };
}

export type { MessagingPump, MessagingPumpDeps };
export { createMessagingPump, nextPumpLook, pumpFailureFields };
