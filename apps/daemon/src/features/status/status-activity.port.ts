import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusActivityObservation } from "./status.types.ts";

/** Cached process activity, screen output and optional reloadable profile hints. */
export interface StatusActivityPort {
  read(seat: SeatName): StatusActivityObservation | Promise<StatusActivityObservation>;
}
