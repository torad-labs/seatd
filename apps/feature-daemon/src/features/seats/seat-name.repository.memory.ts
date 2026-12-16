import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatNameRepository, StoredSeatName } from "./seat-name.repository.ts";
import type { MemoryCheckpoints } from "./seat-storage.memory.ts";

/**
 * The renames of running seats, in memory: a test's, or a daemon's that keeps no store. The memory seat storage's
 * transaction undoes its writes through `checkpoint`, as SQLite's undoes the rows of a rename that did not land whole.
 */
export function createSeatNameRepositoryMemory(): SeatNameRepository & MemoryCheckpoints {
  const entries = new Map<SeatName, StoredSeatName>();
  return {
    checkpoint: (): (() => void) => {
      const saved = new Map(entries);
      return (): void => {
        entries.clear();
        for (const [seat, entry] of saved) {
          entries.set(seat, entry);
        }
      };
    },
    list: (): readonly StoredSeatName[] => [...entries.values()],
    put: (entry: StoredSeatName): void => {
      entries.set(entry.seat, entry);
    },
    remove: (seat: SeatName): void => {
      entries.delete(seat);
    },
  };
}
