import type { Result } from "@seatd/protocol/protocol-result";
import type { SubmitDraftResult } from "@seatd/protocol/verb-submit-draft";
import type { ClientFailure } from "./client-failure.ts";

/** A look at a seat's input box, or, with `draft`, a press on the text whose id a look returned. */
export interface SubmitDraftRequest {
  readonly seat: string;
  readonly draft?: string | undefined;
}

/** The draft submit, behind `submit-draft`. Against a daemon that does not advertise it, it fails `daemon-too-old`. */
export interface SubmitDraftClientVerbs {
  /**
   * Without `draft`, looks and never presses a key: `draft` reports the box's text and id when the box was drawn,
   * holding text, with no dialog on the frame the daemon read. With `draft` set to that id, presses Enter once at most,
   * only if the box still holds the text with that id and no dialog has focus on that frame; other text comes back as
   * `draftChanged` with its own text and id, and nothing is pressed. It never types, edits or clears text. `submitted`
   * means the box emptied after that Enter, not that the program started a turn, nor whose text it was; `seatEnded`
   * means the seat ended after it. Each call with a matching id is one more Enter: after `notCleared`, look again.
   * A draft's `isScrolledPastStart` is true when the box was scrolled past its text's start: the text is only the rows
   * shown and the id covers only those, so a press may submit text above them no one read. False says only that the
   * box is not scrolled past the start; rows a box hides below what it shows, if any, are not read either. Undefined
   * means the daemon did not say: not known.
   */
  submitDraft(request: SubmitDraftRequest): Promise<Result<SubmitDraftResult, ClientFailure>>;
}
