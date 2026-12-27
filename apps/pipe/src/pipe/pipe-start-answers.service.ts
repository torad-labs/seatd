import { describeError } from "./pipe-relay-framing.policy.ts";
import {
  isOfferTaken,
  proposedTaskOf,
  startedSessionOf,
  type ToolAnswer,
  toolAnswerOf,
  withAnswerNote,
} from "./pipe-start-call.policy.ts";
import type { GateState, PendingStart } from "./pipe-start-gate.types.ts";
import { cardLifeMsOf, NOTICE_TTL_MS, type StartIntent } from "./pipe-start-intent.policy.ts";
import {
  type AskerNow,
  forget,
  keepUnder,
  rivalCardsOf,
  saySelf,
  takeCard,
  withdraw,
} from "./pipe-start-intents.service.ts";
import { cardNoteOf, startNoteOf, unkeptNoteOf } from "./pipe-start-note.policy.ts";

/*
 * What a session's launcher does with Claude Desktop's answers to its program's `start_session` and `dismiss_task`
 * calls (docs/architecture.md section 2.1, `pipe-start-gate.service.ts`). An answer that names the new session has what
 * was asked addressed to that session, and is held a short while for the session's launcher to say what it started
 * on. A proposal's answer has what was asked kept under the card it shows. Either reaches the program with one
 * plain note of what the session starts on, or why it is not what was asked.
 */

/** How Desktop's answer to `dismiss_task` opens when the card stays. */
const NOT_WITHDRAWN = "Not withdrawn";

function askerNow(state: GateState): AskerNow {
  const { modes, settings } = state.options;
  return { model: settings.model(), effort: settings.effort(), canApply: modes.isBypassSettled() };
}

function hasAsk(intent: StartIntent): boolean {
  return intent.model !== undefined || intent.effort !== undefined;
}

/** Writes `line` to the program, saying so when it could not be written. */
function writeToProgram(state: GateState, line: string, isCurrent?: () => boolean): void {
  void state.insertToChild?.(line, isCurrent).catch((error: unknown) => {
    state.options.onError?.(`seatd-pipe: start_session answer was not written: ${describeError(error)}`);
  });
}

/** Desktop's answer to a start that named a session, written to the program with what the session started on. */
async function answerStarted(
  state: GateState,
  started: {
    readonly line: string;
    readonly child: string;
    readonly intent: StartIntent;
    readonly generation: number;
    /** Whether the session ran before this call and keeps what it runs on, whatever the call asked. */
    readonly isBriefOnly: boolean;
  },
): Promise<void> {
  const { line, child, intent } = started;
  let noted = line;
  try {
    const outcome = await state.options.follow.outcomeOf(child);
    const hasStarted = outcome === undefined && state.options.follow.hasStarted(child);
    if (hasStarted && !intent.canApply) {
      // Its first launch is over, and what the app asks the user about first is never put in place after it.
      forget(state.options, "addressed", child);
    }
    const asked = { model: intent.model, effort: intent.effort };
    const ranOn = state.options.follow.ranOn(child);
    const said = {
      claim: outcome?.claim,
      unrecorded: outcome?.unrecorded,
      hasStarted,
      ranOn,
      isFromCard: intent.isFromCard,
      canApply: intent.canApply,
      isBriefOnly: started.isBriefOnly,
    };
    noted = withAnswerNote(line, startNoteOf(asked, said));
  } catch (error: unknown) {
    state.options.onError?.(`seatd-pipe: start_session follow-up failed: ${describeError(error)}`);
  }
  const isCurrent = (): boolean => !state.isStopped && state.generation === started.generation;
  if (isCurrent()) {
    await state.insertToChild?.(noted, isCurrent);
  }
}

/** Desktop's answer to a proposal: what was asked is kept under the card it shows, and the program is told. */
function takeProposed(
  state: GateState,
  line: string,
  proposed: { readonly text: string; readonly pending: PendingStart },
): boolean {
  const { intent } = proposed.pending;
  const taskId = proposedTaskOf(proposed.text);
  if (taskId === undefined) {
    return false;
  }
  const rivals = rivalCardsOf(state.options, intent);
  const isKept = keepUnder(state.options, intent, {
    kind: "card",
    id: taskId,
    lifeMs: cardLifeMsOf(proposed.text),
  });
  saySelf(state.options, askerNow(state));
  if (isKept) {
    state.options.follow.watchLater();
  }
  if (!hasAsk(intent) || state.insertToChild === undefined) {
    return false;
  }
  const asked = { model: intent.model, effort: intent.effort };
  const note = cardNoteOf(asked, { canApply: intent.canApply, isKept, rivals });
  writeToProgram(state, withAnswerNote(line, note));
  return true;
}

/**
 * Desktop's answer to an offer. One the user took has a session opening about now, so the offer's card stays the
 * short while that takes, under the id Desktop gives it: the call that writes the session's brief names that id,
 * and its answer takes the card. Any other answer starts no session, and the card goes.
 */
function takeOfferAnswer(
  state: GateState,
  answer: ToolAnswer,
  offer: { readonly intent: StartIntent; readonly offerCard: string },
): void {
  const taskId = proposedTaskOf(answer.text);
  const isTaken = !answer.isError && isOfferTaken(answer.text);
  if (isTaken) {
    const id = taskId ?? offer.offerCard;
    keepUnder(state.options, offer.intent, { kind: "card", id, lifeMs: NOTICE_TTL_MS });
  }
  if (!isTaken || taskId !== undefined) {
    forget(state.options, "card", offer.offerCard);
  }
}

/** Desktop's answer to a `start_session` call the gate holds: true when the gate keeps it to note it. */
function takeStartAnswer(state: GateState, line: string, answer: ToolAnswer): boolean {
  const pending = state.pending.get(answer.requestId);
  if (pending === undefined) {
    return false;
  }
  state.pending.delete(answer.requestId);
  const { ask, notice } = pending;
  if (pending.offerCard !== undefined) {
    takeOfferAnswer(state, answer, { intent: pending.intent, offerCard: pending.offerCard });
    return false;
  }
  if (answer.isError) {
    withdraw(state.options, notice);
    return false;
  }
  if (ask.kind === "proposal") {
    return takeProposed(state, line, { text: answer.text, pending });
  }
  return takeNamed(state, line, { text: answer.text, pending });
}

/**
 * What a call asked of the session `child` Desktop's answer names: what its card holds, for a card's start, else the
 * call's own. A started session whose card is gone took it as it started, with what the user picked there, and keeps
 * that.
 */
function askedOf(
  state: GateState,
  pending: PendingStart,
  child: string | undefined,
): { readonly intent: StartIntent; readonly isBriefOnly: boolean } {
  const { ask, intent } = pending;
  if (child === undefined || ask.kind !== "proposalStart" || ask.taskId === undefined) {
    return { intent, isBriefOnly: false };
  }
  const card = takeCard(state.options, ask.taskId);
  if (card !== undefined) {
    return { intent: card, isBriefOnly: false };
  }
  return { intent, isBriefOnly: state.options.follow.hasStarted(child) };
}

/**
 * Desktop's answer that a session started: what was asked is addressed to the session it names, and the answer is
 * kept to be written with what that session started on. True when the gate keeps it.
 */
function takeNamed(
  state: GateState,
  line: string,
  named: { readonly text: string; readonly pending: PendingStart },
): boolean {
  const { notice, generation } = named.pending;
  const child = startedSessionOf(named.text);
  const { intent, isBriefOnly } = askedOf(state, named.pending, child);
  if (notice === undefined && !hasAsk(intent)) {
    // Nothing was asked and no launch waits for this call: nothing is addressed, and the answer is Desktop's own.
    return false;
  }
  // Addressed before the notice is withdrawn: the new session's launcher never finds neither.
  const isAddressed =
    child !== undefined &&
    (isBriefOnly || keepUnder(state.options, intent, { kind: "addressed", id: child }));
  withdraw(state.options, notice);
  if (child !== undefined && !isAddressed && hasAsk(intent) && state.insertToChild !== undefined) {
    // What was asked could not be left for the session: the program is told, not left to think it was.
    const asked = { model: intent.model, effort: intent.effort };
    writeToProgram(state, withAnswerNote(line, unkeptNoteOf(asked)));
    return true;
  }
  if (child === undefined || !isAddressed) {
    return false;
  }
  if (!hasAsk(intent)) {
    // A session whose first launch is over, as an offer's is when its brief is written, takes nothing addressed.
    if (state.options.follow.hasStarted(child)) {
      forget(state.options, "addressed", child);
    }
    return false;
  }
  state.options.follow.watchLater();
  if (state.insertToChild === undefined) {
    return false;
  }
  void answerStarted(state, { line, child, intent, generation, isBriefOnly }).catch((error: unknown) => {
    state.options.onError?.(`seatd-pipe: start_session answer was not written: ${describeError(error)}`);
  });
  return true;
}

/** Desktop's answer to a `dismiss_task` call: a card that was withdrawn takes what it asked with it. */
function takeDismissal(state: GateState, answer: ToolAnswer, taskId: string): void {
  state.dismissals.delete(answer.requestId);
  if (!(answer.isError || answer.text.startsWith(NOT_WITHDRAWN))) {
    forget(state.options, "card", taskId);
    saySelf(state.options, askerNow(state));
  }
}

/**
 * Desktop's answer to one of the program's calls, when `line` is one the gate waits for: true when the gate keeps
 * it from the program for now, to write it with its note.
 */
function takeAnswerLine(state: GateState, line: string): boolean {
  if (state.pending.size === 0 && state.dismissals.size === 0) {
    return false;
  }
  const answer = toolAnswerOf(line);
  if (answer === undefined) {
    return false;
  }
  const dismissed = state.dismissals.get(answer.requestId);
  if (dismissed !== undefined) {
    takeDismissal(state, answer, dismissed);
    return false;
  }
  return takeStartAnswer(state, line, answer);
}

export { askerNow, hasAsk, takeAnswerLine, writeToProgram };
