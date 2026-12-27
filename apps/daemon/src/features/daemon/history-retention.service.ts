import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";

/*
 * What the daemon's database keeps of the past: once an hour while the daemon serves, each history gives up what is
 * older than HISTORY_KEPT_MS. Each store says which of its old records nothing reads any more. Its deletes run on the
 * main loop, so a long backlog, as a database from before this holds, goes a step at a time.
 */

const DAY_MS = 86_400_000;
const HISTORY_KEPT_DAYS = 30;
/** How long a record stays once it is over. */
const HISTORY_KEPT_MS: number = HISTORY_KEPT_DAYS * DAY_MS;

const LOOK_INTERVAL_MS = 3_600_000;
/** The first look, and each next step while a store has more to give up. */
const STEP_INTERVAL_MS = 1000;
/** The most records a step deletes from each store. */
const STEP_LIMIT = 500;

interface HistoryStore {
  readonly name: string;
  /** Deletes up to `limit` of the records over at `overBy` or before that nothing reads any more; answers how many. */
  prune(overBy: number, limit: number): number;
}

interface HistoryRetentionDeps {
  readonly stores: readonly HistoryStore[];
  readonly clock: Clock;
  readonly logger: Logger;
  /** Whether the daemon serves, which is the only time history is pruned. */
  isReady(): boolean;
}

interface HistoryRetention {
  arm(): void;
  stop(): void;
}

/** One step over every store; true when one of them may hold more. A store that fails holds up no other. */
function pruneStep(deps: HistoryRetentionDeps): boolean {
  const overBy = deps.clock.now() - HISTORY_KEPT_MS;
  let hasMore = false;
  for (const store of deps.stores) {
    try {
      if (store.prune(overBy, STEP_LIMIT) === STEP_LIMIT) {
        hasMore = true;
      }
    } catch (error) {
      deps.logger.error("old history could not be pruned; trying again later", { store: store.name, error });
    }
  }
  return hasMore;
}

function createHistoryRetention(deps: HistoryRetentionDeps): HistoryRetention {
  let timer: TimerId | undefined;

  function look(): void {
    let delayMs = STEP_INTERVAL_MS;
    if (deps.isReady() && !pruneStep(deps)) {
      delayMs = LOOK_INTERVAL_MS;
    }
    timer = deps.clock.setTimer(delayMs, look);
  }

  return {
    arm: (): void => {
      timer = deps.clock.setTimer(STEP_INTERVAL_MS, look);
    },
    stop: (): void => {
      if (timer !== undefined) {
        deps.clock.clearTimer(timer);
      }
    },
  };
}

export type { HistoryRetention };
export { createHistoryRetention, HISTORY_KEPT_MS };
