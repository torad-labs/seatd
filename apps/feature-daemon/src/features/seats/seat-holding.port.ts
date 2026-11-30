import type { Result } from "#kernel/result.ts";
import type { SeatProcess } from "./seat-launcher.port.ts";
import type { ScreenDrawing } from "./seat-screens.port.ts";
import type { HeldTerminal, TerminalReplay } from "./terminal-holder.port.ts";

/*
 * The seat processes the terminal holder keeps, as the seat service drives them (20-terminal-holder.md
 * section 6). `held-terminals.service.ts` implements it over the holder port. The seat service starts
 * processes through the launcher it hands out beside this, and through this takes over the terminals an
 * earlier daemon left, keeps their replays current, and hands them on at a planned stop.
 */

/** A terminal the holder handed this daemon at its start, with the process this daemon drives it through. */
export interface TakenTerminal {
  readonly terminal: HeldTerminal;
  readonly process: SeatProcess;
}

/** What the holding tells the seat service when the holder changes under it. */
export interface HoldingListener {
  /** The holder is stopping and closes every terminal: each seat's exit follows. */
  stopping(): void;
  /** The holder lost this process, which has ended with it: its exit follows at once. */
  ending(process: SeatProcess): void;
  /** The holder still holds this process after a reconnect, and its screen is rebuilt from `replay`. */
  rebuilt(process: SeatProcess, replay: TerminalReplay): void;
  /**
   * A holder answered again after the connection dropped, once what it still holds has been heard: the
   * same one, or a new one in place of the one that held this daemon's seats, whose processes all ended.
   */
  answered(holder: { readonly isNew: boolean }): void;
}

export interface SeatHolding {
  listen(listener: HoldingListener): void;
  /** Connects, and hands over every terminal the holder holds. A refusal means no seat can run. */
  takeOver(): Promise<Result<readonly TakenTerminal[], { readonly reason: string }>>;
  /** Stops listening to a terminal this daemon does not adopt. It stays held, untouched, for a later release. */
  leave(process: SeatProcess): void;
  /** Sends the holder the process's screen as it stood after the bytes it was fed so far. */
  checkpoint(process: SeatProcess, drawing: ScreenDrawing): void;
  /** The planned goodbye: the holder keeps every terminal for the next daemon, and nothing more is sent. */
  detach(): void;
  /** The planned goodbye, waiting until queued checkpoints and `detach` drain or `deadlineMs` passes. */
  detachAndDrain?(deadlineMs: number): Promise<void>;
}
