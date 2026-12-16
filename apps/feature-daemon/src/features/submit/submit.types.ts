import type { SeatName } from "#kernel/seat-name.ts";

/**
 * The input region of a seat's screen, as the agent's TUI draws it. `input-line.policy.ts` derives it
 * from a rendered frame (`submit/ClosedLoop.kt:40-45`).
 */
export type InputLine = string;

/**
 * One cell of a frame, as much of it as the input-line reader needs: the text drawn in it, whether it
 * is drawn dim, the faint intensity of SGR 2, and whether it is drawn inverse, SGR 7, as a program that
 * draws its own cursor draws the cell under it. A screen cell has this shape, so the composition root
 * hands the engine's cells over as they are.
 */
export interface InputCell {
  readonly chars: string;
  readonly style: { readonly isDim: boolean; readonly isInverse: boolean };
}

/** A frame's cells, one row per frame row, one cell per column. */
export type InputCells = readonly (readonly InputCell[])[];

/** The seat is not live: it never was, or it exited before or during the submit. */
export interface SeatGone {
  readonly kind: "seatGone";
  readonly seat: SeatName;
}

/**
 * The seat is live but its terminal did not take this write: the holder is away, not reading, or lost. Every reason
 * but `holderLost` is known before the write was sent, so none of its bytes reached the terminal; `holderLost` is
 * not known, and they may have. Writes the terminal took before this one stay typed.
 */
export interface SeatInputRefused {
  readonly kind: "inputRefused";
  readonly seat: SeatName;
  /** Why, in the seats feature's words: `holderUnreachable`, `holderBacklogged`, `holderDetached`, `holderLost`, `terminalClosed` or `tooLarge`. */
  readonly reason: string;
}

/** A frame's hash, a u32 inside the daemon; the protocol codec renders it as hex (05-ports.md, Screen). */
export type ScreenHash = number;

/** The numbers one submit runs under. The legacy defaults are 3 attempts, 2 s waits, 5 ms polls. */
export interface SubmitLimits {
  readonly maxAttempts: number;
  readonly waitMs: number;
  readonly pollMs: number;
}

export interface SubmitRequest {
  readonly text: string;
  readonly limits: SubmitLimits;
  readonly echoPattern?: RegExp | undefined;
}

/**
 * What a finished submit reports. `attempts` counts the Enter presses, as `ClosedLoop.kt:157-171` does.
 * `inputNotEmpty` and `inputUnavailable` end a submit that sent the seat no key at all: the input held text that
 * is not this submit's to remove, or the input region was not drawn.
 */
export interface SubmitOutcome {
  readonly kind:
    | "submitted"
    | "pasteMarkerInText"
    | "inputNotEmpty"
    | "inputUnavailable"
    | "pasteNotEchoed"
    | "inputNeverCleared"
    | "seatGone";
  readonly attempts: number;
}

export type SubmitState =
  | { readonly kind: "idle" }
  | { readonly kind: "awaitingEmpty"; readonly request: SubmitRequest }
  | { readonly kind: "pasting"; readonly request: SubmitRequest }
  | { readonly kind: "awaitingEcho"; readonly request: SubmitRequest }
  | { readonly kind: "entering"; readonly request: SubmitRequest; readonly attempt: number }
  | { readonly kind: "awaitingCleared"; readonly request: SubmitRequest; readonly attempt: number }
  | { readonly kind: "submitted"; readonly outcome: SubmitOutcome }
  | { readonly kind: "failed"; readonly outcome: SubmitOutcome };

export type SubmitInput =
  | { readonly kind: "submitRequested"; readonly request: SubmitRequest }
  | { readonly kind: "bytesSent" }
  /** The seat's input line after a screen change, or after a fallback poll tick. */
  | { readonly kind: "observed"; readonly inputLine: InputLine }
  /** The wait ran out. Carries one last reading, because the legacy checks once more at the deadline. */
  | { readonly kind: "deadline"; readonly inputLine: InputLine }
  | { readonly kind: "seatGone" };

export type SubmitEffect =
  /** Keys for the seat, as a string the service encodes to bytes and sends through `SeatKeyboard`. */
  | { readonly kind: "sendKeys"; readonly keys: string }
  /** Wait for the input line to be empty, or to show the text, through `ScreenObserver`. */
  | {
      readonly kind: "awaitInput";
      readonly until: "empty" | "echo";
      readonly timeoutMs: number;
      readonly pollMs: number;
    }
  | { readonly kind: "finish"; readonly outcome: SubmitOutcome }
  | {
      readonly kind: "rejected";
      readonly event: SubmitInput["kind"];
      readonly state: SubmitState["kind"];
    };

export interface SubmitTransition {
  readonly state: SubmitState;
  readonly effects: readonly SubmitEffect[];
}
