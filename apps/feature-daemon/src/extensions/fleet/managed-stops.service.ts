import type { SeatName } from "#kernel/seat-name.ts";
import type { Registration } from "./managed.port.ts";
import { endRestoring } from "./managed-restore.service.ts";
import { hasTerminal, terminalOf } from "./managed-terminal.service.ts";
import type { TaskStore } from "./task-store.port.ts";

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

/** Somebody stopped a seat. The launch it is the session of, or the session's terminal of, never comes back. */
function endStopped(store: TaskStore, stop: SeatStop): void {
  for (const record of store.openLaunches()) {
    if (record.receipt.restore !== undefined && isMeantFor(record, stop)) {
      endRestoring(store, record.request.launchKey, "its seat was stopped");
    }
  }
}

export { endStopped, type SeatStop };
