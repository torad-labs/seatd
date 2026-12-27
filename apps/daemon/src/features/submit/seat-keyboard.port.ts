import type { SeatInputRefused } from "#kernel/input-refusal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { SeatGone } from "./submit.types.ts";

/**
 * What submit needs from seats: type into a seat's PTY at once. The root wires it to the seat service's `writeNow`,
 * which skips the seat's input turn, because the loop typing through it holds that turn already.
 */
export interface SeatKeyboard {
  sendBytes(seat: SeatName, bytes: Uint8Array): Result<void, SeatGone | SeatInputRefused>;
}
