import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { NoScreen, ScreenHash } from "./status.types.ts";

export interface StatusScreenPort {
  readHash(seat: SeatName): Result<ScreenHash, NoScreen>;
  lastLine(seat: SeatName): string | undefined;
  /** The terminal produced output this screen never received, so it may not show what the program drew. */
  isIncomplete(seat: SeatName): boolean;
  /** When the live screen opened and when it last received output bytes, if a screen exists for the seat. */
  activityOf?(
    seat: SeatName,
  ): { readonly openedAt: number; readonly lastOutputAt: number | undefined } | undefined;
}
