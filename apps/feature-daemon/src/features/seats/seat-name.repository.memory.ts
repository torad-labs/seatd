import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatNameRepository, StoredSeatName } from "./seat-name.repository.ts";

/** The renames of running seats, in memory: a test's, or a daemon's that keeps no store. */
export function createSeatNameRepositoryMemory(): SeatNameRepository {
  const entries = new Map<SeatName, StoredSeatName>();
  return {
    list: (): readonly StoredSeatName[] => [...entries.values()],
    put: (entry: StoredSeatName): void => {
      entries.set(entry.seat, entry);
    },
    remove: (seat: SeatName): void => {
      entries.delete(seat);
    },
  };
}
