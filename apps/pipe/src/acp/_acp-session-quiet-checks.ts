import {
  answeredIdOf,
  cancelledCardOf,
  cardIdOf,
  drawnTextOf,
  framesOf,
  resultOf,
  type Trace,
} from "./_acp-model-trace.ts";
import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What Desktop is shown, read from a quiet-model run's trace alone, and the invariants on it. Desktop knows a
 * person's turn is open from the prompt that gives `agy` its message until a result names a message; it knows a card
 * is open from the `can_use_tool` it was sent until it answered it or was told to drop it (`control_cancel_request`);
 * and it shows the last `session_state_changed` it was told. So: it is never told `idle` while a person's turn is
 * open; it shows `requires_action` exactly while a card is open; every text `agy` streams while Desktop listens is
 * drawn once, in the order said (a held text is owed only by the end, never twice); and every request Desktop sent is
 * answered by the end.
 */

const QUIET_INVARIANTS = {
  quiet: "a reply nothing but ACP and settled cards follow ends the turn within two settle waits",
  personTurn: "never idle while a person's turn is open",
  cards: "never requires_action with no card open, never idle or running with one open",
  text: "every text agy streams is drawn exactly once, in order",
  answered: "a Desktop control request is answered by the end",
} as const;
type QuietInvariant = (typeof QUIET_INVARIANTS)[keyof typeof QUIET_INVARIANTS];

interface QuietViolation {
  readonly invariant: QuietInvariant;
  readonly subject: string;
  /** The message, card, text or request id it concerns. */
  readonly about?: string | undefined;
}

interface DesktopView {
  /** The last state Desktop was told; none before the first. */
  told: string | undefined;
  /** The message whose turn is open, if a person's turn is. */
  personTurn: string | undefined;
  readonly cards: Set<string>;
  /** The messages whose turn was open when Desktop was told `idle`. */
  readonly idleInTurn: string[];
}

function stateOf(line: JsonRecord): string | undefined {
  if (line.type !== "system" || line.subtype !== "session_state_changed") {
    return undefined;
  }
  return stringField(line, "state");
}

function seeFrame(view: DesktopView, line: JsonRecord): void {
  const state = stateOf(line);
  if (state !== undefined) {
    view.told = state;
    if (state === "idle" && view.personTurn !== undefined) {
      view.idleInTurn.push(view.personTurn);
    }
  }
  const card = cardIdOf(line);
  if (card !== undefined) {
    view.cards.add(card);
  }
  const dropped = cancelledCardOf(line);
  if (dropped !== undefined) {
    view.cards.delete(dropped);
  }
  const result = resultOf(line);
  if (result !== undefined && result.uuid !== null) {
    view.personTurn = undefined;
  }
}

/** What Desktop shows after the first `until` events of the trace. */
function desktopViewOf(trace: Trace, until: number = trace.length): DesktopView {
  const view: DesktopView = { told: undefined, personTurn: undefined, cards: new Set(), idleInTurn: [] };
  for (const event of trace.slice(0, until)) {
    if (event.kind === "frame") {
      seeFrame(view, event.line);
    } else if (event.kind === "prompt" && event.message !== undefined && view.personTurn === undefined) {
      view.personTurn = event.message;
    } else if (event.kind === "card_answer") {
      view.cards.delete(event.id);
    }
  }
  return view;
}

/** The state invariants, at a moment the session has settled with Desktop still listening. */
function stateViolations(trace: Trace): readonly QuietViolation[] {
  const view = desktopViewOf(trace);
  const found: QuietViolation[] = view.idleInTurn.map((about) => ({
    invariant: QUIET_INVARIANTS.personTurn,
    subject: "told idle while the turn was open",
    about,
  }));
  const shown = view.told ?? "idle";
  if (view.personTurn !== undefined && shown === "idle") {
    found.push({ invariant: QUIET_INVARIANTS.personTurn, subject: "left idle", about: view.personTurn });
  }
  const [card] = view.cards;
  if (card !== undefined && shown !== "requires_action") {
    found.push({ invariant: QUIET_INVARIANTS.cards, subject: `${shown} with a card open`, about: card });
  }
  if (card === undefined && shown === "requires_action") {
    found.push({ invariant: QUIET_INVARIANTS.cards, subject: "requires_action with no card open" });
  }
  return found;
}

/**
 * Each text drawn, in the order drawn, as the texts `agy` said: a reply drawn whole from the transcript counts as the
 * chunks ACP streamed of it (`replies`), so a reply drawn from both shows as drawn twice.
 */
function drawnSaid(
  trace: Trace,
  isSaid: (text: string) => boolean,
  replies: ReadonlyMap<string, readonly string[]>,
): string[] {
  const drawn: string[] = [];
  for (const line of framesOf(trace)) {
    const text = drawnTextOf(line);
    if (text !== undefined && isSaid(text)) {
      drawn.push(text);
    } else if (text !== undefined) {
      drawn.push(...(replies.get(text) ?? []));
    }
  }
  return drawn;
}

/** The texts `agy` streamed while Desktop listened, in order; each is unique in a run. */
function saidTexts(trace: Trace): readonly string[] {
  const said: string[] = [];
  for (const event of trace) {
    if (event.kind === "input_closed") {
      break;
    }
    if (event.kind === "said") {
      said.push(event.text);
    }
  }
  return said;
}

/** Drawn twice or out of order is wrong at any moment; never drawn, only by the end. */
function textOnceViolations(
  trace: Trace,
  options: { readonly isEnd: boolean; readonly replies: ReadonlyMap<string, readonly string[]> },
): readonly QuietViolation[] {
  const said = saidTexts(trace);
  const order = new Map(said.map((text, at) => [text, at]));
  const seen = new Set<string>();
  const found: QuietViolation[] = [];
  let last = -1;
  for (const text of drawnSaid(trace, (drawn) => order.has(drawn), options.replies)) {
    const at = order.get(text) ?? -1;
    if (seen.has(text)) {
      found.push({ invariant: QUIET_INVARIANTS.text, subject: "a text drawn twice", about: text });
    } else if (at < last) {
      found.push({ invariant: QUIET_INVARIANTS.text, subject: "a text drawn out of order", about: text });
    }
    seen.add(text);
    last = Math.max(last, at);
  }
  if (options.isEnd) {
    for (const text of said.filter((each) => !seen.has(each))) {
      found.push({ invariant: QUIET_INVARIANTS.text, subject: "a text Desktop never saw", about: text });
    }
  }
  return found;
}

/** Every control request Desktop sent that no `control_response` answered. */
function unansweredViolations(trace: Trace): readonly QuietViolation[] {
  const answered = new Set(framesOf(trace).map(answeredIdOf));
  const found: QuietViolation[] = [];
  for (const event of trace) {
    if (event.kind === "control" && !answered.has(event.id)) {
      const subject = stringField(event.request, "subtype") ?? "?";
      found.push({ invariant: QUIET_INVARIANTS.answered, subject, about: event.id });
    }
  }
  return found;
}

export type { DesktopView, QuietInvariant, QuietViolation };
export { desktopViewOf, QUIET_INVARIANTS, stateViolations, textOnceViolations, unansweredViolations };
