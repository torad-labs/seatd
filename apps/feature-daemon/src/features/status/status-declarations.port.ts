import type { SeatName } from "#kernel/seat-name.ts";
import type { StatusDeclarationRead } from "./status.types.ts";

export interface StatusDeclarationsPort {
  /** The seat's stored row, or that it is damaged, or that it has none. */
  read(seat: SeatName): StatusDeclarationRead;
}
