import type { Clock } from "@seatd/host/clock.port";
import type { Logger } from "@seatd/host/logger.port";
import type { TerminalTable } from "#features/terminals/terminal-table.service.ts";
import type { HolderServer } from "./holder-server.service.ts";

/*
 * The holder's stop (doc 20 section 3): it tells its controller `stopping`, closes every terminal, which sends each
 * process SIGHUP as a real terminal's close does, reports each exit as it comes, and sends SIGKILL to what is left
 * after 10 s. The controller then gets what is still queued for it, for a bounded time, and every connection ends.
 */

/** How long the processes have to end after their terminals close, before SIGKILL. */
const KILL_AFTER_MS = 10_000;
/** How long the processes have to end after SIGKILL: one in uninterruptible sleep is left behind past it. */
const KILLED_GRACE_MS = 2000;
/** How long the controller has to read the last exits before every connection ends. */
const FLUSH_DEADLINE_MS = 2000;

/** Settles true when `done` settles first, false when `ms` pass first. */
function _within(clock: Clock, ms: number, done: Promise<void>): Promise<boolean> {
  return new Promise<boolean>((settle: (isDone: boolean) => void, fail: (reason: unknown) => void): void => {
    const timer = clock.setTimer(ms, (): void => settle(false));
    void done.then(
      (): void => {
        clock.clearTimer(timer);
        settle(true);
      },
      (error: unknown): void => {
        clock.clearTimer(timer);
        fail(error);
      },
    );
  });
}

export interface HolderStopDeps {
  readonly table: TerminalTable;
  readonly server: HolderServer;
  readonly clock: Clock;
  readonly logger: Logger;
}

/** Stops every terminal and ends every connection. Settles once that is done. */
export async function stopHolder(deps: HolderStopDeps): Promise<void> {
  const { table, server, clock, logger } = deps;
  logger.info("the holder is stopping");
  server.announceStopping(KILL_AFTER_MS);
  table.closeAll();
  if (!(await _within(clock, KILL_AFTER_MS, table.allExited()))) {
    logger.warn("processes still ran after their terminals closed, and get SIGKILL");
    table.killRemaining();
    if (!(await _within(clock, KILLED_GRACE_MS, table.allExited()))) {
      logger.error("processes still ran after SIGKILL, and are left behind");
    }
  }
  if (!(await _within(clock, FLUSH_DEADLINE_MS, server.flushed()))) {
    logger.warn("the controller did not read its last frames in time");
  }
  server.close();
}

/** The stop phases run in sequence; service supervisors must leave time for all three. */
export const HOLDER_STOP_BUDGET_MS: number = KILL_AFTER_MS + KILLED_GRACE_MS + FLUSH_DEADLINE_MS;
