import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusPressureSnapshot, StatusProcessSnapshot } from "./status.types.ts";

/**
 * The seat's row as the seats service holds it: its process, the work its caller labelled it with, its launch, the
 * pressure on its run, and whether its program changed scope.
 */
export interface StatusProcessPort {
  describe(seat: SeatName): StatusProcessSnapshot | undefined;
  /**
   * The pressure on the seat's current run and what it cost since the run began; undefined for a seat with no run of
   * its own. Read only by `status`, never by `list`.
   */
  pressure(seat: SeatName): StatusPressureSnapshot | undefined;
  /** Whether the seat's program runs in another scope than the seat's own. */
  hasChangedScope(seat: SeatName): boolean;
}
