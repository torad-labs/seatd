import { upstreamModelOf } from "./acp-args.policy.ts";
import { type ChangeCard, type ChoiceKind, changeCardOf } from "./acp-change-card.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { textOf } from "./acp-export.policy.ts";
import { markWaitingEnqueued } from "./acp-inbox-steer.service.ts";
import { recordField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { askOwnQuestion } from "./acp-own-question.service.ts";
import { warnPerson } from "./acp-person-notice.service.ts";
import { isHeldInPlace } from "./acp-scheduler.service.ts";
import { holdUntilMade, releaseServedChange } from "./acp-served-change.service.ts";
import { interruptAgyTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { answerAsTypedChoice, isPersonsMessage } from "./acp-stop-unsent.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";
import type { AgyWork } from "./agy-connection.types.ts";

/*
 * `agy` takes its model, effort and folders only as it starts. One with work running is given a change of them once
 * that work ends, and the person is shown a card meanwhile (`acp-change-card.policy.ts`): wait, switch now and end that
 * work, or drop the change. Until the change is made or dropped its request keeps its place in the queue
 * (`acp-served-change.service.ts`), so a message sent after it is held too and is answered under what the person
 * picked. The card stays once they chose to wait, with the two ways past the wait, and is written anew when a message
 * joins the wait, so the wait is never silent and never needs a message sent twice.
 */

/** Changes can depend on each other (a relative folder or the next model's effort). Keep them ordered. */
interface Change {
  readonly label: string;
  /** The request that asked for it, when it keeps its place in the queue until the change is made or dropped. */
  readonly requestId?: string;
  apply(): void;
  /** The change is dropped, for the reason given, which is what its request is answered with. */
  cancel(why: string): void;
}

interface Batch {
  readonly changes: Change[];
  question: AbortController;
  /** The card that is open now, if one is. */
  asking?: { readonly signal: AbortSignal; readonly isForMessages: boolean } | undefined;
  /** The person chose to wait: the card stays, without that choice. */
  isWaitChosen?: boolean;
  /** How many times in a row the card came back with none of its choices. */
  putAside?: number;
}

/**
 * What a change's request is answered with when the person dropped it on the card. Desktop puts its own words around
 * a refused pick ("Couldn't switch to <model>: ... Still using <model>."), so this says only whose doing it was.
 */
const DROPPED_BY_PERSON = "You cancelled the change.";
/** The same when the `agy` that was to take the change ended first: the pick was lost, and picking again makes it. */
const DROPPED_WITH_AGY = "The change was cancelled: Gemini ended before it took it. Pick it again.";

/** How often a card that came back with none of its choices is shown again before a message or a change shows it. */
const ASIDE_LIMIT = 3;

const pending = new WeakMap<LiveSession, Batch>();

function pendingChangesOf(live: LiveSession | undefined): string[] {
  if (live === undefined) {
    return [];
  }
  return pending.get(live)?.changes.map(({ label }) => label) ?? [];
}

function sameWork(before: AgyWork, after: AgyWork): boolean {
  return (
    before.owner === after.owner &&
    before.turn === after.turn &&
    after.tasks.every((task) => before.tasks.includes(task)) &&
    after.calls.every((call) => before.calls.includes(call)) &&
    after.steers.every((message) => before.steers.includes(message))
  );
}

function free(state: AcpSessionState, change: Change, onward: "turn" | "next-turn"): void {
  if (change.requestId !== undefined) {
    releaseServedChange(state, change.requestId, onward);
  }
}

function cancelChanges(live: LiveSession, why: string): void {
  const batch = pending.get(live);
  if (batch === undefined) {
    return;
  }
  pending.delete(live);
  batch.question.abort();
  live.pendingCwd = undefined;
  live.pendingModel = undefined;
  for (const change of batch.changes.toReversed()) {
    change.cancel(why);
  }
}

/** What a switch made now would end, each part by the name the person knows it by. */
function workNamed(live: LiveSession, work: AgyWork | undefined): string[] {
  const tasks = work?.tasks.map((task) => `\`${live.drawer.descriptionOf(task) ?? task}\``) ?? [];
  if (work?.turn === undefined) {
    return tasks;
  }
  return ["the running turn", ...tasks];
}

/** How many messages are held behind the changes that wait. */
function heldMessages(state: AcpSessionState): number {
  const at = state.queuedActions.findIndex(isHeldInPlace);
  if (at < 0) {
    return 0;
  }
  const isHeld = (action: (typeof state.queuedActions)[number]): boolean =>
    action.kind === "user" && state.stoppedMessages?.has(action.uuid) !== true;
  return state.queuedActions.slice(at).filter(isHeld).length;
}

function cardOf(state: AcpSessionState, live: LiveSession, work: AgyWork | undefined): ChangeCard {
  const upstream = upstreamModelOf(state.currentModel, live.roster, state.deps.prefix);
  return changeCardOf({
    changes: pendingChangesOf(live),
    model: live.roster.models.find(({ id }) => id === upstream)?.label ?? state.currentModel,
    work: workNamed(live, work),
    held: heldMessages(state),
    isWaiting: pending.get(live)?.isWaitChosen === true,
  });
}

/** Ends the work the card named for the changes; with other work running by now, the card is written for that. */
function switchNow(state: AcpSessionState, live: LiveSession, before: AgyWork | undefined): void {
  const { connection } = live;
  const after = connection.workAtRisk?.();
  const batch = pending.get(live);
  const isSame = before !== undefined && after !== undefined && sameWork(before, after);
  if (isSame && connection.endForChange !== undefined) {
    interruptAgyTurn(state);
    connection.endForChange((task) => live.drawer.endStoppedTask(task));
  } else if (batch !== undefined && connection.endForChange !== undefined) {
    ask(state, live, batch);
  }
}

/** What the person chose about the changes that wait, with the card they chose from and the work it named. */
interface Taken {
  readonly batch: Batch;
  readonly card: ChangeCard;
  readonly kind: ChoiceKind | undefined;
  readonly before: AgyWork | undefined;
}

/**
 * Does what was chosen. Anything but a choice put the card aside, as Desktop does for the person when they write a
 * message: it is shown once more, so the ways past the wait stay within reach. A client that puts every card aside is
 * not asked without end: past the limit a line says what waits and how to go on.
 */
function decide(state: AcpSessionState, live: LiveSession, taken: Taken): void {
  const { batch, card, kind, before } = taken;
  if (kind === "keep") {
    cancelChanges(live, DROPPED_BY_PERSON);
    return;
  }
  if (kind === "now") {
    switchNow(state, live, before);
    return;
  }
  if (kind === "wait" && batch.isWaitChosen !== true) {
    batch.putAside = 0;
  } else {
    batch.putAside = (batch.putAside ?? 0) + 1;
  }
  if (batch.putAside > ASIDE_LIMIT) {
    warnPerson(state, card.aside);
    return;
  }
  batch.isWaitChosen = true;
  ask(state, live, batch);
}

async function offerChange(state: AcpSessionState, live: LiveSession, batch: Batch): Promise<void> {
  const { signal } = batch.question;
  const before = live.connection.workAtRisk?.();
  const card = cardOf(state, live, before);
  batch.asking = { signal, isForMessages: card.isForMessages };
  const { question, choices } = card;
  const choice = await askOwnQuestion(state, { isPersistent: true, question, choices, signal });
  if (signal.aborted || state.isClosed || state.live !== live || pending.get(live) !== batch) {
    // Withdrawn: the changes were made or dropped, or a card written anew is the one open now.
    return;
  }
  batch.asking = undefined;
  decide(state, live, { batch, card, kind: card.kindOf(choice), before });
}

/** Shows the card for the changes that wait, in place of the one open now. */
function ask(state: AcpSessionState, live: LiveSession, batch: Batch): void {
  batch.question.abort();
  batch.question = new AbortController();
  void offerChange(state, live, batch).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not present change options: ${describeError(error)}`);
    warnPerson(state, "The change is queued for idle. Choose the setting again to see interruption options.");
  });
}

/**
 * A message joined the wait. One the person typed that names a choice is their answer: it does what the button does
 * and is no message for Gemini, so it is answered as a stopped one is, and shown as their own words
 * (`answerAsTypedChoice`). A peer's or a program's message names no choice. Any other is held behind the changes and
 * recorded as queued, and the card says so, unless the one open already does.
 */
function remindOfChanges(state: AcpSessionState, live: LiveSession, message: QueuedUserAction): void {
  const batch = pending.get(live);
  if (batch === undefined) {
    return;
  }
  const before = live.connection.workAtRisk?.();
  const card = cardOf(state, live, before);
  let kind: ChoiceKind | undefined;
  if (isPersonsMessage(message)) {
    kind = card.kindOf(textOf(recordField(message.line, "message")?.content));
  }
  if (kind !== undefined) {
    answerAsTypedChoice(state, message);
    state.kickActions();
    batch.putAside = 0;
    batch.question.abort();
    decide(state, live, { batch, card, kind, before });
    return;
  }
  // Held, it is queued as one sent during a turn is: Desktop keeps it as the person's to send if the session closes
  // before the change is made, and it leaves that queue when it is shown.
  markWaitingEnqueued(state, live);
  if (batch.asking?.isForMessages !== true && heldMessages(state) > 0) {
    batch.putAside = 0;
    ask(state, live, batch);
  }
}

/** Adds `change` to those that wait for `live`'s work to end, in its place in the queue, and shows the card. */
function awaitIdle(state: AcpSessionState, live: LiveSession, change: Change): Batch {
  if (change.requestId !== undefined) {
    holdUntilMade(state, change.requestId);
  }
  const batch: Batch = pending.get(live) ?? { changes: [], question: new AbortController() };
  batch.isWaitChosen = false;
  batch.putAside = 0;
  batch.changes.push({
    ...change,
    cancel: (why: string): void => {
      change.cancel(why);
      free(state, change, "turn");
    },
  });
  pending.set(live, batch);
  live.cancelChanges = (): void => cancelChanges(live, DROPPED_WITH_AGY);
  live.remindOfChanges = (message: QueuedUserAction): void => remindOfChanges(state, live, message);
  ask(state, live, batch);
  return batch;
}

/** Register the install at the real idle boundary. Never hold the input drain while the user decides. */
function atChangeBoundary(state: AcpSessionState, live: LiveSession, change: Change): void {
  if (live.connection.atIdle === undefined) {
    change.apply();
    free(state, change, "turn");
    return;
  }
  let waiting: Batch | undefined;
  let applied = false;
  live.connection.atIdle((): void => {
    applied = true;
    if (waiting !== undefined) {
      if (pending.get(live) !== waiting) {
        return;
      }
      waiting.question.abort();
      waiting.changes.shift();
      if (waiting.changes.length === 0) {
        pending.delete(live);
      }
    }
    if (state.isClosed || state.live !== live) {
      change.cancel(DROPPED_WITH_AGY);
    } else {
      change.apply();
    }
    // Made as the work ended: the turn ending here takes no more messages, so what waited opens the next.
    let onward: "turn" | "next-turn" = "turn";
    if (waiting !== undefined) {
      onward = "next-turn";
    }
    free(state, change, onward);
  });
  if (!applied) {
    waiting = awaitIdle(state, live, change);
  }
}

export { atChangeBoundary, pendingChangesOf };
