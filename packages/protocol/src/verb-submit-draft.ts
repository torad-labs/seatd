import type { JsonValue } from "./json-value.types.ts";
import { ok, type ParseResult } from "./protocol-result.ts";
import {
  type OrUnknown,
  objectOf,
  requireMember,
  requireNumber,
  requireString,
} from "./result-field-readers.ts";
import type { VerbShape as SubmitDraftShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";
import { parseSeatOnly, type SeatArguments } from "./verbs-seat-or-nothing.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly submitDraft: SubmitDraftShape<SeatArguments, SubmitDraftResult>;
  }
}

const CAPABILITY_PLACE = 46;

/** The hello lists it when the daemon serves `submitDraft`. */
const SUBMIT_DRAFT_CAPABILITY = "submit-draft";

/**
 * How a draft submit ended. `submitted`: Enter was pressed once and the box then read empty. `notCleared`: Enter was
 * pressed once and the box still held text, or a dialog or an undrawn box took its place. `dialog`, `inputHidden` and
 * `noDraft`: no key was sent, because a dialog had focus, no box was drawn, or the box was empty.
 */
const DRAFT_OUTCOMES = ["submitted", "notCleared", "dialog", "inputHidden", "noDraft"] as const;

type DraftOutcome = (typeof DRAFT_OUTCOMES)[number];

/**
 * What a draft submit did. `enterPresses` is 0 or 1: the verb never presses Enter twice. `screenHash` is the frame's
 * hash once it ended, as `submit` renders it. An outcome a newer daemon added reads as `unknown`.
 */
interface SubmitDraftResult {
  readonly outcome: OrUnknown<DraftOutcome>;
  readonly enterPresses: number;
  readonly screenHash: string;
}

function readSubmitDraftResult(result: JsonValue): ParseResult<SubmitDraftResult> {
  const shape = objectOf(result);
  if (!shape.ok) {
    return shape;
  }
  const outcome = requireMember(shape.value, "outcome", { members: DRAFT_OUTCOMES });
  if (!outcome.ok) {
    return outcome;
  }
  const enterPresses = requireNumber(shape.value, "enterPresses");
  if (!enterPresses.ok) {
    return enterPresses;
  }
  const screenHash = requireString(shape.value, "screenHash");
  if (!screenHash.ok) {
    return screenHash;
  }
  return ok({ outcome: outcome.value, enterPresses: enterPresses.value, screenHash: screenHash.value });
}

/**
 * `submitDraft`: submits text already in a seat's input box, put there by a person, an agent or the program, when the
 * caller has decided it should go. It looks at the frame once in the seat's input turn and presses Enter at most once,
 * only on a frame that showed the box drawn, holding text, with no dialog; it never types, edits or clears text.
 * `submitted` says the box emptied after that Enter, not that the program started a turn (a busy one queues it) nor
 * whose text it was. After `notCleared` Enter was pressed, and pressing it again blindly could answer a dialog.
 */
const SUBMIT_DRAFT_VERB: VerbSpec<SeatArguments, SubmitDraftResult> = {
  verbClass: "ordinary",
  targetArgument: "seat",
  capability: SUBMIT_DRAFT_CAPABILITY,
  addedCapabilities: [{ capability: SUBMIT_DRAFT_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseSeatOnly,
  readResult: readSubmitDraftResult,
};

export type { DraftOutcome, SubmitDraftResult };
export { SUBMIT_DRAFT_CAPABILITY, SUBMIT_DRAFT_VERB };
