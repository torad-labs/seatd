import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";

const FIRST_RETRY_MS = 1000;
const MAX_RETRY_MS = 30_000;

interface RecoveryRetryDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  isReady(): boolean;
  attempt(): Promise<boolean>;
}

interface RetryState {
  timer: TimerId | undefined;
  work: Promise<void> | undefined;
  delayMs: number;
  isStopped: boolean;
  isRequested: boolean;
}

interface RetryContext {
  readonly deps: RecoveryRetryDeps;
  readonly state: RetryState;
}

interface RecoveryRetry {
  run(): Promise<void>;
  settled(): Promise<void>;
  stop(): void;
}

function schedule(context: RetryContext, hasPending: boolean): void {
  const { deps, state } = context;
  if (!hasPending || state.isStopped || !deps.isReady()) {
    state.delayMs = FIRST_RETRY_MS;
    return;
  }
  state.timer = deps.clock.setTimer(state.delayMs, (): void => {
    state.timer = undefined;
    void run(context).catch((error: unknown) => {
      deps.logger.error("scheduled seat recovery retry failed unexpectedly", { error });
    });
  });
  state.delayMs = Math.min(state.delayMs * 2, MAX_RETRY_MS);
}

function run(context: RetryContext): Promise<void> {
  const { deps, state } = context;
  if (state.isStopped || !deps.isReady()) {
    return Promise.resolve();
  }
  if (state.work !== undefined) {
    state.isRequested = true;
    return state.work;
  }
  if (state.timer !== undefined) {
    deps.clock.clearTimer(state.timer);
    state.timer = undefined;
  }
  state.work = deps
    .attempt()
    .then(
      (hasPending: boolean): void => schedule(context, hasPending),
      (error: unknown): void => {
        deps.logger.error("pending seat restoration failed; retrying later", { error });
        schedule(context, true);
      },
    )
    .finally((): void => {
      state.work = undefined;
      if (state.isRequested) {
        state.isRequested = false;
        void run(context).catch((error: unknown) => {
          deps.logger.error("queued seat recovery retry failed unexpectedly", { error });
        });
      }
    });
  return state.work;
}

function stop(context: RetryContext): void {
  const { deps, state } = context;
  state.isStopped = true;
  if (state.timer !== undefined) {
    deps.clock.clearTimer(state.timer);
    state.timer = undefined;
  }
}

function createRecoveryRetry(deps: RecoveryRetryDeps): RecoveryRetry {
  const context: RetryContext = {
    deps,
    state: {
      timer: undefined,
      work: undefined,
      delayMs: FIRST_RETRY_MS,
      isStopped: false,
      isRequested: false,
    },
  };
  return {
    run: (): Promise<void> => run(context),
    settled: (): Promise<void> => context.state.work ?? Promise.resolve(),
    stop: (): void => stop(context),
  };
}

export type { RecoveryRetry, RecoveryRetryDeps };
export { createRecoveryRetry };
