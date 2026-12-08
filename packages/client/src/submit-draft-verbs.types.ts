import type { Result } from "@seatd/protocol/protocol-result";
import type { SubmitDraftResult } from "@seatd/protocol/verb-submit-draft";
import type { ClientFailure } from "./client-failure.ts";

/** The draft submit, behind `submit-draft`. Against a daemon that does not advertise it, it fails `daemon-too-old`. */
export interface SubmitDraftClientVerbs {
  /**
   * Presses Enter at most once on text already in the seat's input box, and only when the daemon saw the box drawn,
   * holding text, with no dialog; it never types, edits or clears text. `submitted` means the box emptied after that
   * Enter, not that the program started a turn, nor whose text it was. After `notCleared` Enter was pressed: do not
   * press it again blindly. `dialog`, `inputHidden` and `noDraft` sent no key.
   */
  submitDraft(seat: string): Promise<Result<SubmitDraftResult, ClientFailure>>;
}
