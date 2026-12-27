import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatRecord } from "./seat.types.ts";

/** The live seat registry: every seat from admission until it is reaped. Memory only. */
export interface SeatRepository {
  get(seat: SeatName): SeatRecord | undefined;
  /** Inserts the record, or replaces the one with the same seat name. */
  put(record: SeatRecord): void;
  remove(seat: SeatName): void;
  /** Every record, in the order the seats were first put. */
  live(): readonly SeatRecord[];
  count(): number;
}
