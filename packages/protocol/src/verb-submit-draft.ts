import { argumentsOf, isJsonObjectValue, requireStringField } from "./field-readers.ts";
import type { JsonObject, JsonValue } from "./json-value.types.ts";
import { malformed, ok, type ParseResult } from "./protocol-result.ts";
import {
  booleanOrUndefined,
  type OrUnknown,
  objectOf,
  requireMember,
  requireNumber,
  requireString,
} from "./result-field-readers.ts";
import type { VerbShape as SubmitDraftShape } from "./verb-set.types.ts";
import type { VerbSpec } from "./verb-spec.ts";

declare module "./verb-set.types.ts" {
  interface VerbShapes {
    readonly submitDraft: SubmitDraftShape<SubmitDraftArguments, SubmitDraftResult>;
  }
}

const CAPABILITY_PLACE = 46;

/** The hello lists it when the daemon serves `submitDraft`. */
const SUBMIT_DRAFT_CAPABILITY = "submit-draft";

/** A draft's id: the first 16 hex digits of the SHA-256 of the box's text as seatd read it, in UTF-8. */
const DRAFT_ID_DIGITS = 16;
const DRAFT_ID = /^[0-9a-f]{16}$/u;

/**
 * How a draft submit ended.
 * - `draft`: a look only (no `draft` was given): the box was drawn and held text, with no dialog on that frame.
 * - `draftChanged`: the box holds text whose id is not the one given, so nothing was pressed.
 * - `submitted`: Enter was pressed once and the box then read empty.
 * - `notCleared`: Enter was pressed once and, by the end of the wait, the box still held text, or a dialog or an
 *   undrawn box took its place.
 * - `seatEnded`: Enter was pressed once and then the seat ended, as a draft like `/exit` ends its program.
 * - `dialog`, `inputHidden`, `noDraft`: nothing was pressed, because on the frame seatd looked at a dialog had focus,
 *   no box was drawn, or the box was empty.
 */
const DRAFT_OUTCOMES = [
  "draft",
  "draftChanged",
  "submitted",
  "notCleared",
  "seatEnded",
  "dialog",
  "inputHidden",
  "noDraft",
] as const;

type DraftOutcome = (typeof DRAFT_OUTCOMES)[number];

/** `submitDraft`'s arguments: the seat, and, to press, the id of the draft the caller decided should go. */
interface SubmitDraftArguments {
  readonly seat: string;
  readonly draft: string | undefined;
}

/**
 * The text in a seat's input box as seatd read it, and its id. `isScrolledPastStart` (wire `scrolledPastStart`) is
 * true when the box was scrolled past its text's start: seatd read only the rows shown, the id covers only those rows,
 * and seatd cannot see the rest. False says only that the box is not scrolled past the start: rows a box hides below
 * what it shows, if any, are not read either. An older daemon that does not say leaves it undefined: not known.
 */
interface DraftText {
  readonly id: string;
  readonly text: string;
  readonly isScrolledPastStart: boolean | undefined;
}

/**
 * What a draft submit did. `enterPresses` is 0 or 1: the verb never presses Enter twice in one call. `screenHash` is
 * the last frame seatd read of the seat, as `submit` renders it. `draft` is the box's text and id, for `draft` and
 * `draftChanged`. An outcome a newer daemon added reads as `unknown`.
 */
interface SubmitDraftResult {
  readonly outcome: OrUnknown<DraftOutcome>;
  readonly enterPresses: number;
  readonly screenHash: string;
  readonly draft: DraftText | undefined;
}

function isDraftId(value: JsonValue | undefined): value is string {
  return typeof value === "string" && DRAFT_ID.test(value);
}

function parseSubmitDraft(args: JsonObject | undefined): ParseResult<SubmitDraftArguments> {
  const present = argumentsOf(args);
  const seat = requireStringField(present, "seat");
  if (!seat.ok) {
    return seat;
  }
  const { draft } = present;
  if (draft === undefined || draft === null) {
    return ok({ seat: seat.value, draft: undefined });
  }
  if (!isDraftId(draft)) {
    return malformed("draft must be the 16 lowercase hex digits a look returned as draft.id");
  }
  return ok({ seat: seat.value, draft });
}

/** The reply's draft: required with `draft` and `draftChanged`, and read whenever it is there. */
function readDraft(result: JsonObject, outcome: OrUnknown<DraftOutcome>): ParseResult<DraftText | undefined> {
  const { draft } = result;
  if (draft === undefined) {
    if (outcome === "draft" || outcome === "draftChanged") {
      return malformed("reply has no draft");
    }
    return ok(undefined);
  }
  if (!isJsonObjectValue(draft) || typeof draft.id !== "string" || typeof draft.text !== "string") {
    return malformed("reply has no valid draft");
  }
  return ok({
    id: draft.id,
    text: draft.text,
    isScrolledPastStart: booleanOrUndefined(draft, "scrolledPastStart"),
  });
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
  const draft = readDraft(shape.value, outcome.value);
  if (!draft.ok) {
    return draft;
  }
  return ok({
    outcome: outcome.value,
    enterPresses: enterPresses.value,
    screenHash: screenHash.value,
    draft: draft.value,
  });
}

/**
 * `submitDraft`: submits text already in a seat's input box, put there by a person, an agent or the program, once the
 * caller has seen that exact text and decided it should go. It runs in two calls. With only `seat` it looks and never
 * presses a key, and reports the box's text with its id. With `draft` set to that id it looks again and presses Enter
 * once only if the box's text still has that id, the box is drawn and no dialog has focus on that frame; otherwise it
 * reports the text the box holds now. It never types, edits or clears text.
 *
 * Limits: the look covers the frame seatd read, not bytes another writer sent that the program has not drawn yet. For
 * a box scrolled past its text's start seatd reads only the rows shown, so the id covers what is visible; the reply's
 * `draft.scrolledPastStart` is true then, and a press is still allowed, the caller choosing it knowing so. A draft that
 * begins with `/` is the program's own command: with its completion menu open, Enter runs what the menu highlights,
 * and seatd does not read that menu as a dialog (not verified against live programs). `submitted` says the box
 * emptied, not that the program started a turn (a busy one queues it) nor whose text it was. Each call with a matching
 * id is one more Enter, so after `notCleared` the caller looks again rather than repeating the call.
 */
const SUBMIT_DRAFT_VERB: VerbSpec<SubmitDraftArguments, SubmitDraftResult> = {
  access: {
    callers: "everyone",
    attach: "never",
    web: "control",
    mode: "exclusive",
    targetRelations: ["self", "owned-child", "granted"],
  },
  waits: false,
  targetArgument: "seat",
  capability: SUBMIT_DRAFT_CAPABILITY,
  addedCapabilities: [{ capability: SUBMIT_DRAFT_CAPABILITY, place: CAPABILITY_PLACE, optIn: undefined }],
  parseArguments: parseSubmitDraft,
  readResult: readSubmitDraftResult,
};

export type { DraftOutcome, DraftText, SubmitDraftArguments, SubmitDraftResult };
export { DRAFT_ID_DIGITS, SUBMIT_DRAFT_CAPABILITY, SUBMIT_DRAFT_VERB };
