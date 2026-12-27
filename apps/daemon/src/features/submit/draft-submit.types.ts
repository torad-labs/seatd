import type { InputLine, SubmitLimits } from "./submit.types.ts";
import type { EntryView } from "./turn-entry.types.ts";

/**
 * The text in a seat's input box as seatd read it, and its id: a fingerprint of exactly that text. `isScrolledPastStart`
 * is true when the box was scrolled past its text's start: the text is only the rows shown, and the id covers only
 * those. False says only that: rows a box hides below what it shows, if any, are not read either.
 */
export interface Draft {
  readonly id: string;
  readonly text: string;
  readonly isScrolledPastStart: boolean;
}

/**
 * How a draft submit ended. A look (no id given) ends `draft`, with the box's text and id, and presses nothing. A press
 * presses nothing when the box holds other text than the id names (`draftChanged`, with that text). `submitted`,
 * `notCleared` and `seatEnded` follow the one Enter: the box read empty; by the end of the wait it still held text or a
 * dialog or an undrawn box took its place; or the seat ended. `dialog`, `inputHidden` and `noDraft` press nothing: on
 * the frame looked at a dialog had focus, no box was drawn, or the box was empty. `seatGone`: the seat went away before
 * any key reached it. The type holds the guarantee: Enter is pressed once at most, and never with a draft reported.
 */
export type DraftSubmitMachineOutcome =
  | { readonly kind: "draft" | "draftChanged"; readonly enterPresses: 0; readonly draft: Draft }
  | { readonly kind: "submitted" | "notCleared" | "seatEnded"; readonly enterPresses: 1 }
  | { readonly kind: "dialog" | "inputHidden" | "noDraft" | "seatGone"; readonly enterPresses: 0 };

export type DraftSubmitState =
  | { readonly kind: "idle" }
  /** The one look at the frame, before any key; `expected` is the id a press was given, absent for a look. */
  | { readonly kind: "looking"; readonly limits: SubmitLimits; readonly expected: string | undefined }
  /** Enter went to the keyboard; waiting for it to take the byte. */
  | { readonly kind: "entering"; readonly limits: SubmitLimits }
  /** Enter was taken; watching the box empty. */
  | { readonly kind: "awaitingCleared" }
  | { readonly kind: "ended"; readonly outcome: DraftSubmitMachineOutcome };

export type DraftSubmitInput =
  | { readonly kind: "requested"; readonly limits: SubmitLimits; readonly expected: string | undefined }
  | { readonly kind: "bytesSent" }
  /**
   * The box's text, its id, whether the box showed all of it, and what surrounds it, after a screen change or a
   * poll tick.
   */
  | {
      readonly kind: "observed";
      readonly inputLine: InputLine;
      readonly view: EntryView;
      readonly draftId: string;
      readonly isScrolledPastStart: boolean;
    }
  /** The wait ran out, with one last reading taken at the deadline. */
  | {
      readonly kind: "deadline";
      readonly inputLine: InputLine;
      readonly view: EntryView;
      readonly draftId: string;
      readonly isScrolledPastStart: boolean;
    }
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
