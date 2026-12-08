import type { InputLine, SubmitLimits } from "./submit.types.ts";
import type { EntryView } from "./turn-entry.types.ts";

/**
 * How a draft submit ended. `submitted`: Enter was pressed once and the box then read empty. `notCleared`: Enter was
 * pressed once and, by the end of the wait, the box still held text or a dialog or an undrawn box took its place.
 * `dialog`, `inputHidden` and `noDraft` send no key: a dialog had focus, no box was drawn, or the box was empty.
 * `seatGone`: the seat went away.
 */
export interface DraftSubmitMachineOutcome {
  readonly kind: "submitted" | "notCleared" | "dialog" | "inputHidden" | "noDraft" | "seatGone";
  /** 0 or 1: the machine never presses Enter twice. */
  readonly enterPresses: number;
}

export type DraftSubmitState =
  | { readonly kind: "idle" }
  /** The one look at the frame, before any key. */
  | { readonly kind: "looking"; readonly limits: SubmitLimits }
  /** Enter went to the keyboard; waiting for it to take the byte. */
  | { readonly kind: "entering"; readonly limits: SubmitLimits }
  /** Enter was taken; watching the box empty. */
  | { readonly kind: "awaitingCleared" }
  | { readonly kind: "ended"; readonly outcome: DraftSubmitMachineOutcome };

export type DraftSubmitInput =
  | { readonly kind: "requested"; readonly limits: SubmitLimits }
  | { readonly kind: "bytesSent" }
  /** The box's text and what surrounds it, after a screen change or a poll tick. */
  | { readonly kind: "observed"; readonly inputLine: InputLine; readonly view: EntryView }
  /** The wait ran out, with one last reading taken at the deadline. */
  | { readonly kind: "deadline"; readonly inputLine: InputLine; readonly view: EntryView }
  | { readonly kind: "seatGone" };

export type DraftSubmitEffect =
  /** Read the box at once, then on each frame change or poll tick, and once more at the deadline. */
  | { readonly kind: "awaitInput"; readonly timeoutMs: number; readonly pollMs: number }
  /** Keys for the seat, which the service encodes and sends through `SeatKeyboard`. */
  | { readonly kind: "sendKeys"; readonly keys: string }
  | { readonly kind: "finish"; readonly outcome: DraftSubmitMachineOutcome }
  | {
      readonly kind: "rejected";
      readonly event: DraftSubmitInput["kind"];
      readonly state: DraftSubmitState["kind"];
    };

export interface DraftSubmitTransition {
  readonly state: DraftSubmitState;
  readonly effects: readonly DraftSubmitEffect[];
}
