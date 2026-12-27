import type { SeatName } from "#kernel/seat-name.ts";

/**
 * How a seat's program takes the owner's own turn, the seam the turn inbox is built on (docs/harness-profiles.md). The
 * queue and the connections know only this port, never how text reaches the program. The terminal adapter
 * (`composition/turn-entry-bridge.ts`) types into the program's input box and judges every result on the screen.
 *
 * A native adapter would implement the same four calls with its own hold reasons, and nothing else changes: a
 * Claude Code mod calling `prompt.submit` (reason `stopped-at-desk` once it refuses submits after an Escape at the
 * desk), or one stream-json `{"type":"user",...}` line on a pipe seat's stdin, as Claude Desktop runs Claude Code.
 * Neither is built. Hold and refusal reasons are open strings: the queue passes an adapter's reasons through by
 * name, and a client shows them by name.
 */
export interface TurnEntry {
  /** Enters one whole message as the owner's own turn, all or nothing. It takes the seat's input gate itself. */
  enter(seat: SeatName, request: TurnEntryRequest): Promise<TurnEntryAnswer>;
  /** What the seat shows now: its box and its activity. Types nothing. */
  look(seat: SeatName): Promise<TurnLook>;
  /**
   * Erases the box only when it holds exactly `text`, whitespace aside, and nothing else; given `typedPieces`, only
   * when it holds exactly the first that many pieces of it, what a `held` entry left there.
   */
  erase(seat: SeatName, text: string, options?: TurnEraseOptions): Promise<TurnErase>;
  /** One interrupt of the running turn; never on an idle seat, never into a question. */
  interrupt(seat: SeatName): Promise<TurnInterrupt>;
}

/** How much of the text to erase: the pieces a `held` answer said an interrupted entry typed, or all of it. */
export interface TurnEraseOptions {
  readonly typedPieces?: number | undefined;
}

/**
 * One message to enter, and the two hooks the adapter runs just before something reaches the seat for it, so the
 * caller can store a mark first (35-durable-turn-inbox.md section 4).
 */
export interface TurnEntryRequest {
  readonly text: string;
  /**
   * How many pieces of it an earlier entry typed that the box still holds behind what interrupted it: a `held`
   * answer's `typedPieces`, 0 for none. The entry resumes at that piece when the box still ends with the one before.
   */
  readonly resumeAt: number;
  /** The adapter calls it just before the first key of each attempt it types, a resumed attempt's too. */
  onTyping(): void;
  /** The adapter calls it once, just before the one Enter, after the whole text was seen in the box. */
  onEnter(): void;
  /**
   * Aborts when the queue is closed (the seat ended or lost its input box). An entry that has not begun must not
   * begin, and one under way must send no further key, Enter included: once the queue has answered its message
   * from a close, nothing more may be typed for it.
   */
  readonly signal: AbortSignal;
  /** Whether the queue still owns the same seat run. */
  isCurrent?(): boolean;
}

/**
 * How an entry ended. `entered`: the whole text was seen in the box, Enter pressed and the box seen cleared;
 * `isSeatIdle` is whether the seat was idle at Enter (when it was not, the program queued the message). `held`:
 * nothing typed, and the message waits for `reason`; `box` is what the box holds when that is the reason.
 * `typedPieces` says how many pieces of the message are in the box (an entry that a dialog interrupted), absent for
 * none; a later `enter` with it as `resumeAt` resumes it, and `erase` with it takes them back. `heldAfterEnter`: Enter was pressed and a dialog opened instead
 * of the program taking the message; whether it ran, came back or went is judged from the screen once the dialog
 * closes. `refused`: the message cannot go as it is, or its entry failed (`detail` says which step and whether the
 * box was erased). `seatGone`: the seat ended.
 */
export type TurnEntryAnswer =
  | { readonly kind: "entered"; readonly isSeatIdle: boolean }
  | {
      readonly kind: "held";
      readonly reason: string;
      readonly detail?: string | undefined;
      readonly box?: string | undefined;
      readonly typedPieces?: number | undefined;
    }
  | { readonly kind: "heldAfterEnter"; readonly reason: string }
  | { readonly kind: "uncertain"; readonly reason: string; readonly detail?: string | undefined }
  | { readonly kind: "refused"; readonly reason: string; readonly detail?: string | undefined }
  | { readonly kind: "seatGone" };

/** What the seat's box shows: nothing, text (`isPartial` when a scrolled box hides part of it), or no box drawn. */
export type TurnBox =
  | { readonly kind: "empty" }
  | { readonly kind: "text"; readonly text: string; readonly isPartial: boolean }
  | { readonly kind: "unknown" };

/**
 * What the seat's program is doing, read from its screen at the moment: `working` (its working line shows),
 * `waiting` (a dialog is open), `idle`, or `unknown`. The activity `seatd list` shows lags and is not used.
 */
export type TurnActivity = "working" | "idle" | "waiting" | "unknown";

/** The seat as it looks now, or that it is gone. */
export type TurnLook =
  | { readonly kind: "seen"; readonly box: TurnBox; readonly activity: TurnActivity }
  | { readonly kind: "seatGone" };

export type TurnErase =
  | { readonly kind: "erased" }
  | { readonly kind: "notErased"; readonly detail: string }
  | { readonly kind: "seatGone" };

/** A refused interrupt may report terminal-input-uncertain when the connection failed during handoff. */
export type TurnInterrupt = { readonly kind: "sent" } | { readonly kind: "refused"; readonly reason: string };
