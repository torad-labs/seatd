import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { InputLine, ScreenHash, SeatGone } from "./submit.types.ts";

/**
 * How long a wait lasts. The submit service owns time: it aborts the signal from a `Clock` timer at
 * the next poll tick or the deadline, whichever comes first, and the observer then settles at once.
 */
export interface WaitOptions {
  readonly signal: AbortSignal;
}

/** `cancelled` means the signal fired before the screen changed. */
export type WaitFailure = SeatGone | { readonly kind: "cancelled" };

/**
 * What submit needs from screen: read the seat's input line and hash, and wake when its frame changes.
 * The legacy polled the frame every 5 ms (`submit/ClosedLoop.kt:60-74`); here a change wakes the wait
 * and the poll survives as the fallback tick (06-state-machines.md section 3).
 */
export interface ScreenObserver {
  /** The frame's input region, through `readInputLine` in `input-line.policy.ts`. */
  readInputLine(seat: SeatName): Result<InputLine, SeatGone>;
  /** The current frame's hash, which the submit reply carries (`server/Dispatch.kt:990-996`). */
  readHash(seat: SeatName): Result<ScreenHash, SeatGone>;
  /** Settles with the new hash on the next frame change, or a failure when the seat goes or the signal fires. */
  waitForChange(seat: SeatName, options: WaitOptions): Promise<Result<ScreenHash, WaitFailure>>;
}
