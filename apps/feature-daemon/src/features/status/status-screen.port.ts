import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { NoScreen, ScreenHash } from "./status.types.ts";

export interface StatusScreenPort {
  readHash(seat: SeatName): Result<ScreenHash, NoScreen>;
  lastLine(seat: SeatName): string | undefined;
}
