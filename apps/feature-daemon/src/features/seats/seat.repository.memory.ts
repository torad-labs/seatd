import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatRepository } from "./seat.repository.ts";
import type { SeatRecord } from "./seat.types.ts";

/** The registry the daemon runs in production: live seats do not survive a restart. */
export function createSeatRepositoryMemory(): SeatRepository {
  const records = new Map<SeatName, SeatRecord>();
  return {
    get: (seat: SeatName): SeatRecord | undefined => records.get(seat),
    put: (record: SeatRecord): void => {
      records.set(record.seat, record);
    },
    remove: (seat: SeatName): void => {
      records.delete(seat);
    },
    live: (): readonly SeatRecord[] => [...records.values()],
    count: (): number => records.size,
  };
}
