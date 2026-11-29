import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { ScreenObserver } from "./screen-observer.port.ts";
import type { SeatGone } from "./submit.types.ts";
import type { EntryView } from "./turn-entry.types.ts";

/**
 * What entering a turn needs from the screen beyond the closed loop: whether the frame shows the box drawn with no
 * dialog, a dialog, or no box. It is read with the box's text at every look, so a key is typed only on a frame
 * that showed the box and no dialog just before it.
 */
export interface TurnScreen extends ScreenObserver {
  readEntryView(seat: SeatName): Result<EntryView, SeatGone>;
}
