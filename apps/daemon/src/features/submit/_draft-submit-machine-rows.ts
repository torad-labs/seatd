import type {
  DraftSubmitEffect,
  DraftSubmitInput,
  DraftSubmitMachineOutcome,
  DraftSubmitState,
} from "./draft-submit.types.ts";
import type { SubmitLimits } from "./submit.types.ts";
import type { EntryView } from "./turn-entry.types.ts";

/*
 * The draft-submit machine's states and events as its tests write them: a look, a press given the id of `DRAFT`,
 * and readings of the box whose id is the text's own, as the service gives each reading.
 */

const WAIT_MS = 2000;
const POLL_MS = 5;
const ENTER = "\r";
const DRAFT = "a draft someone left";
const OTHER = "a draft someone left, and kept typing";

const limits: SubmitLimits = { waitMs: WAIT_MS, pollMs: POLL_MS };

/** One row of the transition table: from a state, on an event, to a state with its effects. */
interface Row {
  readonly name: string;
  readonly from: DraftSubmitState;
  readonly event: DraftSubmitInput;
  readonly to: DraftSubmitState;
  readonly effects: readonly DraftSubmitEffect[];
}

/** The machine only compares ids, so any id that differs with the text stands in for the service's fingerprint. */
function idOf(text: string): string {
  return `id:${text}`;
}

const idle: DraftSubmitState = { kind: "idle" };
const lookOnly: DraftSubmitState = { kind: "looking", limits, expected: undefined };
const pressing: DraftSubmitState = { kind: "looking", limits, expected: idOf(DRAFT) };
const entering: DraftSubmitState = { kind: "entering", limits };
const awaitingCleared: DraftSubmitState = { kind: "awaitingCleared" };

/** A reading of a box not scrolled past its text's start, as most are. */
function observed(inputLine: string, view: EntryView = "clear"): DraftSubmitInput {
  return { kind: "observed", inputLine, view, draftId: idOf(inputLine), isScrolledPastStart: false };
}

function deadline(inputLine: string, view: EntryView = "clear"): DraftSubmitInput {
  return { kind: "deadline", inputLine, view, draftId: idOf(inputLine), isScrolledPastStart: false };
}

/** A reading of a box scrolled past its text's start: `inputLine` is only the rows shown. */
function scrolled(inputLine: string): DraftSubmitInput {
  return { kind: "deadline", inputLine, view: "clear", draftId: idOf(inputLine), isScrolledPastStart: true };
}

function noKey(kind: "dialog" | "inputHidden" | "noDraft" | "seatGone"): DraftSubmitMachineOutcome {
  return { kind, enterPresses: 0 };
}

function pressed(kind: "submitted" | "notCleared" | "seatEnded"): DraftSubmitMachineOutcome {
  return { kind, enterPresses: 1 };
}

function ended(outcome: DraftSubmitMachineOutcome): Pick<Row, "to" | "effects"> {
  return { to: { kind: "ended", outcome }, effects: [{ kind: "finish", outcome }] };
}

export type { Row };
export {
  awaitingCleared,
  DRAFT,
  deadline,
  ENTER,
  ended,
  entering,
  idle,
  idOf,
  limits,
  lookOnly,
  noKey,
  OTHER,
  observed,
  POLL_MS,
  pressed,
  pressing,
  scrolled,
  WAIT_MS,
};
