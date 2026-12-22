import type { SeatName } from "#kernel/seat-name.ts";
import { endRestoring } from "./managed-restore.service.ts";
import { hasTerminal, terminalOf } from "./managed-terminal.service.ts";
import type { ManagedDeps, TaskStore } from "./task-store.port.ts";

type Features = ManagedDeps["features"];

/**
 * The seats as managed sessions stop them themselves. The root tells of every kill of a seat, at once and before it
 * answers, and one of these is no wish of anybody's that the session stay away.
 */
function ownStops(features: Features): { features: Features; isOwn(): boolean } {
  const { seats } = features;
  let depth = 0;
  return {
    isOwn: () => depth > 0,
    features: {
      ...features,
      seats: {
        ...seats,
        kill(seat: SeatName, label?: string): ReturnType<typeof seats.kill> {
          depth += 1;
          try {
            return seats.kill(seat, label);
          } finally {
            depth -= 1;
          }
        },
      },
    },
  };
}

/** Somebody stopped a seat. The launch it is the session of, or the session's terminal of, never comes back. */
function endStopped(store: TaskStore, seat: SeatName): void {
  for (const record of store.openLaunches()) {
    const isOfIt = record.seat === seat || (hasTerminal(record) && terminalOf(record.seat) === seat);
    if (record.receipt.restore !== undefined && isOfIt) {
      endRestoring(store, record.request.launchKey, "its seat was stopped");
    }
  }
}

export { endStopped, ownStops };
