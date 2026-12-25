import type { GridSize } from "#kernel/grid-size.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { TerminalReplay } from "./terminal-holder.port.ts";

/** A seat's screen drawn as bytes that redraw it on a blank screen of `size` (20-terminal-holder.md section 5). */
export interface ScreenDrawing {
  readonly screen: Uint8Array;
  readonly size: GridSize;
  /** The screen's revision when it was drawn, which tells a later drawing whether anything changed. */
  readonly revision: number;
}

/** What seats needs from screen: one screen per seat, fed every chunk the seat writes. */
export interface SeatScreens {
  open(seat: SeatName, size: GridSize): void;
  /** Returns the query replies the seat must receive, often empty. Throws when the parser fails. */
  feed(seat: SeatName, chunk: Uint8Array): Uint8Array;
  resize(seat: SeatName, size: GridSize): void;
  /** Replaces the seat's screen engine in place at its current size, and marks the screen as `markTruncated` does. */
  reset(seat: SeatName): void;
  markTruncated(seat: SeatName): void;
  /** Closes the screen, and drops the text `freeze` kept of it. */
  close(seat: SeatName): void;
  /** Closes the screen as the seat's process ends, keeping what it printed readable by `capture` until `close`. */
  freeze(seat: SeatName): void;
  /** The seat's screen as it stands, or undefined when it has none or holds a synchronized update. */
  checkpoint(seat: SeatName): ScreenDrawing | undefined;
  /** Opens the seat's screen rebuilt from `replay`, dropping the replies its queries ask for. */
  restore(seat: SeatName, replay: TerminalReplay): void;
}
