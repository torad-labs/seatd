import type { SeatName } from "#kernel/seat-name.ts";
import type { Registration } from "./managed.port.ts";
import { endRestoring } from "./managed-restore.service.ts";
import { hasTerminal, terminalOf } from "./managed-terminal.service.ts";
import type { ManagedDeps } from "./task-store.port.ts";

/** A stop of a seat, as the root tells of every one. */
interface SeatStop {
  readonly seat: SeatName;
  /** The episode label the stop was limited to. */
  readonly label: string | undefined;
}

/**
 * Whether a stop is meant for the session. Its terminal is stopped under the session's source by the session itself,
 * whose bridge and daemon end one with the other: that says nothing of whether the session is wanted.
 */
function isMeantFor(record: Registration, { seat, label }: SeatStop): boolean {
  if (record.seat === seat) {
    return true;
  }
  return hasTerminal(record) && terminalOf(record.seat) === seat && label !== record.source;
}

/**
 * Somebody stopped a seat. The launch it is the session of, or the session's terminal of, never comes back. The stop
 * itself goes on whatever comes of this: a store that is unavailable keeps nobody from stopping a seat.
 */
function endStopped(deps: ManagedDeps, stop: SeatStop): void {
  try {
    const store = deps.store(false);
    for (const record of store?.openLaunches() ?? []) {
      if (store !== undefined && record.receipt.restore !== undefined && isMeantFor(record, stop)) {
        endRestoring(store, record.request.launchKey, "its seat was stopped");
      }
    }
  } catch (error) {
    deps.io.logger.error("a stopped managed session may come back", { seat: stop.seat, error });
  }
}

export { endStopped, type SeatStop };
