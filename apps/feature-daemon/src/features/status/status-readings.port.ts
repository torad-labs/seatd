import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusActivityState } from "./status.types.ts";

/**
 * Where each activity reading status makes is handed on: the state it assessed, the one its evidence reports, and
 * when it was observed. The daemon keeps each seat's record of activity from these (09-wire-protocol.md,
 * activityHistory), so the record never reads a seat again for itself.
 */
export interface StatusReadingsPort {
  noted(seat: SeatName, reading: { readonly state: StatusActivityState; readonly at: number }): void;
}
