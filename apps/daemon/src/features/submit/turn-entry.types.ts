import type { InputLine, SubmitLimits } from "./submit.types.ts";

/**
 * One message to enter as the owner's own turn: its pieces, each one paste under the program's fold rule. The
 * box is read first, and nothing is typed unless it is empty.
 */
export interface TurnEnterRequest {
  readonly kind: "enter";
  /**
   * The characters at the start of the text the program takes as a mode switch and does not show in the box (a
   * leading `!` puts Claude Code in shell mode): the first piece is expected in the box without them. "" for none.
   */
  readonly hiddenPrefix: string;
  /** How many pieces an earlier attempt typed already and the box still holds, paused behind a dialog; 0 for none. */
  readonly resumeAt: number;
  /** The pieces in order; joined, they are the message exactly (turn-pieces.policy.ts). */
  readonly pieces: readonly string[];
  /**
   * Set for a program whose pastes are not cut: the text goes as one piece, which the box may show whole, by its last
   * rows, or as the marker `echoPattern` names.
   */
  readonly uncut?: { readonly echoPattern: RegExp | undefined } | undefined;
  /** How long to wait after a piece that is only whitespace, which no echo can show. */
  readonly settleMs: number;
  /** The closed loop's numbers: each wait's length and poll, and how many times Enter is pressed. */
  readonly limits: SubmitLimits;
}

/**
 * Text seatd entered that is still in the box, to be erased: a message the program moved back there. The caller
 * has seen that the box holds exactly this text.
 */
export interface TurnEraseRequest {
  readonly kind: "erase";
  readonly text: string;
  readonly limits: SubmitLimits;
}

export type TurnEntryRequest = TurnEnterRequest | TurnEraseRequest;

/**
 * What the frame shows around the input at a look: the box drawn with no dialog (`clear`), a dialog open (a
 * program removes its box while one has focus, and a key typed then lands in the dialog), or no box drawn.
 */
export type EntryView = "clear" | "dialog" | "boxHidden";

/**
 * How an entry or an erase ended. `enterPresses` counts the Enter presses. `unseenPiece` is the 1-based piece
 * never seen in the box, for `notSeen`. `isErased` says whether the box read empty after the erase that a failed
 * entry ends with. `box` is the box's text, for `boxNotEmpty` and for `boxChanged` while the box is drawn.
 */
export interface TurnEntryMachineOutcome {
  readonly kind:
    | "entered"
    | "boxNotEmpty"
    | "notSeen"
    | "notCleared"
    | "boxChanged"
    | "paused"
    | "dialogAfterEnter"
    | "erased"
    | "notErased"
    | "seatGone"
    | "pasteMarkerInText"
    | "emptyText";
  readonly enterPresses: number;
  readonly unseenPiece?: number | undefined;
  readonly isErased?: boolean | undefined;
  readonly box?: string | undefined;
  /** For `paused`: why nothing more was typed, and how many pieces are in the box. */
  readonly pause?: Exclude<EntryView, "clear"> | undefined;
  readonly typedPieces?: number | undefined;
}

/** What an erase that ends a failed entry reports afterwards; `none` is an erase asked for alone. */
export type AfterErase = { readonly kind: "none" } | { readonly kind: "notSeen"; readonly piece: number };

export type TurnEntryState =
  | { readonly kind: "idle" }
  | { readonly kind: "readingBox"; readonly request: TurnEnterRequest }
  | {
      readonly kind: "pasting";
      readonly request: TurnEnterRequest;
      readonly piece: number;
      /** The box's text just before the piece went, so a piece that repeats the box's end is seen only once it changes. */
      readonly before: string;
    }
  | { readonly kind: "settling"; readonly request: TurnEnterRequest; readonly piece: number }
  | { readonly kind: "checking"; readonly request: TurnEnterRequest; readonly next: number }
  | {
      readonly kind: "awaitingEcho";
      readonly request: TurnEnterRequest;
      readonly piece: number;
      readonly before: string;
    }
  | { readonly kind: "entering"; readonly request: TurnEnterRequest; readonly presses: number }
  | { readonly kind: "awaitingCleared"; readonly request: TurnEnterRequest; readonly presses: number }
  | {
      readonly kind: "erasing";
      readonly limits: SubmitLimits;
      readonly after: AfterErase;
      readonly presses: number;
    }
  | {
      readonly kind: "awaitingErased";
      readonly limits: SubmitLimits;
      readonly after: AfterErase;
      readonly presses: number;
    }
  | { readonly kind: "entered"; readonly outcome: TurnEntryMachineOutcome }
  | { readonly kind: "failed"; readonly outcome: TurnEntryMachineOutcome };

export type TurnEntryInput =
  | { readonly kind: "requested"; readonly request: TurnEntryRequest }
  | { readonly kind: "bytesSent" }
  /** The box's text and what surrounds it, after a screen change or a poll tick. */
  | { readonly kind: "observed"; readonly inputLine: InputLine; readonly view: EntryView }
  /** The wait ran out, with one last reading taken at the deadline. */
  | { readonly kind: "deadline"; readonly inputLine: InputLine; readonly view: EntryView }
  /** The settle wait after a whitespace-only piece is over. */
  | { readonly kind: "settled" }
  | { readonly kind: "seatGone" };

export type TurnEntryEffect =
  /**
   * The first key of this attempt is about to go to the seat: the caller's hook runs here, before the first byte of
   * every attempt that sends one, a resumed attempt too (35-durable-turn-inbox.md section 4).
   */
  | { readonly kind: "typingStarts" }
  /** The one Enter is about to go: the caller's hook runs here, once, after every piece was seen and before `\r`. */
  | { readonly kind: "enterStarts" }
  /** Keys for the seat, which the service encodes and sends through `SeatKeyboard`. */
  | { readonly kind: "sendKeys"; readonly keys: string }
  /** Read the box at once, then on each frame change or poll tick, and once more at the deadline. */
  | { readonly kind: "awaitInput"; readonly timeoutMs: number; readonly pollMs: number }
  /** Wait this long on the clock, then send `settled`. */
  | { readonly kind: "settle"; readonly ms: number }
  | { readonly kind: "finish"; readonly outcome: TurnEntryMachineOutcome }
  | {
      readonly kind: "rejected";
      readonly event: TurnEntryInput["kind"];
      readonly state: TurnEntryState["kind"];
    };

export interface TurnEntryTransition {
  readonly state: TurnEntryState;
  readonly effects: readonly TurnEntryEffect[];
}
