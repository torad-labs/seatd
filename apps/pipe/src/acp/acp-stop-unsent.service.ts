import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { errorResultFrame, resultFrame } from "./acp-frames.policy.ts";
import { isInboxEntry, recordWithdrawal } from "./acp-inbox-cancel.service.ts";
import { isSettingsChange } from "./acp-request-decisions.policy.ts";
import { isHeldInPlace } from "./acp-scheduler.service.ts";
import { contextWindowOf } from "./acp-session-context.service.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import { STOPPED_REASON } from "./acp-stop-reason.policy.ts";
import { isShownRunning, isTurnInProgress } from "./acp-turn-progress.service.ts";
import { presentUserEntry, wasPresented } from "./acp-turn-prompt.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";
import { isTypedTurn } from "./acp-typed-turn.policy.ts";

/*
 * Stop for the messages a person sent that `agy` has not been given. Desktop's `interrupt` while no turn runs reaches
 * each of them, queued or taken by the action runner, wherever it waits: behind an open of `agy`, the busy-record
 * write, a `UserPromptSubmit` hook, a change of mode, the MCP chain, the roster. Each is answered in its place in the
 * queue with one result saying it was stopped, and `agy` is never given it: each step before the prompt asks
 * `isAnsweredAsStopped`, the last in the same tick as the prompt, and none is steered into a running turn. A message
 * sent after the Stop is not reached and runs. A Stop while a turn runs is the turn's alone (`interruptAgyTurn`) and
 * what waits behind it runs after it, as before: a Desktop turn from the moment `agy` is given its message until
 * Desktop has its result, through giving it again to an `agy` opened in place of one lost holding it; a turn `agy`
 * began itself; a prompt it still holds. A change of settings is not a message: one waiting for the open is made of
 * the `agy` that opens. While `agy` only holds a prompt for work left in the background, a message held behind a change
 * that waits for that work (`acp-served-change.service.ts`) is reached too: it is in no turn, and would wait on.
 */

/** A message the person typed: not a peer's, not a `seatd` inbox delivery, not one Desktop sends on its own. */
function isPersonsMessage(entry: QueuedUserAction): boolean {
  return entry.peerDelivery === undefined && !isInboxEntry(entry) && isTypedTurn(entry);
}

function isMessage(action: QueuedAction): action is QueuedUserAction {
  return action.kind === "user";
}

/** The messages held behind a change `agy` takes once its work ends: they are in no turn, and no prompt of `agy`'s. */
function heldBehindChange(state: AcpSessionState): QueuedUserAction[] {
  const at = state.queuedActions.findIndex(isHeldInPlace);
  if (at < 0) {
    return [];
  }
  return state.queuedActions.slice(at).filter(isMessage);
}

/** The messages a Stop reaches now: all `agy` has not been given, with no turn; none while Desktop's turn runs. */
function reachedByStop(state: AcpSessionState): QueuedUserAction[] {
  if (isShownRunning(state)) {
    return [];
  }
  if (isTurnInProgress(state)) {
    // `agy` only holds a prompt for work in the background: what is held behind a change is not that prompt's.
    return heldBehindChange(state);
  }
  const waiting: QueuedUserAction[] = [];
  if (state.dispatching?.phase === "taken") {
    waiting.push(state.dispatching.entry);
  }
  return [...waiting, ...state.queuedActions.filter(isMessage)];
}

/** Desktop's `interrupt` while no turn runs: marks the person's messages `agy` has not been given as stopped. */
function stopUnsentMessages(state: AcpSessionState): void {
  for (const entry of reachedByStop(state).filter(isPersonsMessage)) {
    state.stoppedMessages ??= new Set();
    state.stoppedMessages.add(entry.uuid);
  }
}

/**
 * `entry` is answered without being shown: one taken from Desktop's queue and never shown is recorded as gone from it,
 * as a withdrawn one is, so its answer leaves no entry waiting.
 */
function recordUnshownGone(state: AcpSessionState, entry: QueuedUserAction): void {
  if (entry.isQueued && !wasPresented(entry)) {
    recordWithdrawal(state, entry.uuid);
  }
}

/** The messages the person typed as their choice on a card, by session and uuid, until each is answered. */
const typedChoices = new WeakMap<AcpSessionState, Set<string>>();

/**
 * `entry` names the person's choice on a card, typed as a message: it does what the choice does and is no message for
 * `agy`, so it is answered as one a Stop reached is, and shown as their own words then (`recordAnswered`).
 */
function answerAsTypedChoice(state: AcpSessionState, entry: QueuedUserAction): void {
  state.stoppedMessages ??= new Set();
  state.stoppedMessages.add(entry.uuid);
  const typed = typedChoices.get(state) ?? new Set<string>();
  typedChoices.set(state, typed.add(entry.uuid));
}

/**
 * `entry` is answered as stopped. One the person typed as their choice on a card (`typedChoices`) is their own words,
 * said and done: it is shown as their message, live and in the transcript, as one `agy` read is (`presentUserEntry`),
 * so a session opened again shows the words once and holds nothing in Desktop's queue to send later. Any other was
 * never shown, and leaves the queue (`recordUnshownGone`).
 */
function recordAnswered(state: AcpSessionState, entry: QueuedUserAction): void {
  const { live } = state;
  if (typedChoices.get(state)?.delete(entry.uuid) !== true || live === undefined) {
    recordUnshownGone(state, entry);
    return;
  }
  presentUserEntry(state, live, entry).catch((error: unknown): void =>
    state.deps.log(`seatd-pipe: could not write a typed choice's line: ${describeError(error)}`),
  );
}

/**
 * Called at each step before `agy` is given `entry`: a message a Stop reached is answered, once, with a result saying
 * it was stopped, and the caller goes no further with it. One taken from Desktop's queue and not yet shown is
 * recorded as gone from it, as a withdrawn one is. A message `agy` let go of unread past the bound on giving it back
 * (`settleSteersAtTurnEnd`) is answered so too, or, past a failure and not shown to the person, with an error result
 * saying it was not run (`notRunReason`).
 */
function isAnsweredAsStopped(state: AcpSessionState, entry: QueuedUserAction): boolean {
  if (state.stoppedMessages?.delete(entry.uuid) !== true) {
    return false;
  }
  if (state.isClosed) {
    return true;
  }
  recordAnswered(state, entry);
  const sessionId = state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  const context = { sessionId, uuid: (): string => state.deps.uuid() };
  if (entry.notRunReason !== undefined) {
    state.interaction.settleInput(entry.uuid, { status: "dropped", reason: entry.notRunReason });
    state.deps.writeLine(errorResultFrame(context, entry.notRunReason, entry.uuid));
    return true;
  }
  state.interaction.settleInput(entry.uuid, { status: "withdrawn", reason: "stopped" });
  state.deps.writeLine(
    resultFrame(context, {
      userMessageUuid: entry.uuid,
      stopReason: STOPPED_REASON,
      error: undefined,
      durationMs: 0,
      usage: EMPTY_USAGE,
      model: state.currentModel,
      window: contextWindowOf(state),
    }),
  );
  return true;
}

/**
 * The action runner is done with `entry` without giving it to `agy` or answering it as stopped, as when its hook's
 * block was being answered when the Stop came: its mark goes, unless it is back in the queue to run later.
 */
function forgetStop(state: AcpSessionState, entry: QueuedUserAction): void {
  if (!state.queuedActions.includes(entry)) {
    state.stoppedMessages?.delete(entry.uuid);
  }
}

/**
 * A queued action no message at priority "now" goes past: a mode change, a change of model or effort that waits its
 * turn in the queue, or a message a Stop reached. A change already on its way to `agy` (`serving`) goes there whatever
 * waits behind it, so it is no barrier: it moves ahead with the message instead (`carryServedChanges`).
 */
function isSendNowBarrier(state: AcpSessionState, action: QueuedAction): boolean {
  if (action.kind === "control") {
    const isWaitingChange =
      action.isRepeat !== true && isSettingsChange(action.request) && action.serving === undefined;
    return action.beginMode !== undefined || isWaitingChange;
  }
  return state.stoppedMessages?.has(action.uuid) === true;
}

/**
 * How far forward a message at priority "now" sent at `sentAt` in the queue may go, -1 for all the way: never past
 * a change of mode, model or effort it was written for that still waits its turn, nor past a message a Stop reached,
 * whose result comes first. Only what was queued before it counts: a change sent after the message is not one the
 * message was written for.
 */
function sendNowBarrierOf(state: AcpSessionState, sentAt: number): number {
  return state.queuedActions.slice(0, sentAt).findLastIndex((action) => isSendNowBarrier(state, action));
}

/**
 * Where in the queue a message at priority "now" sent at `sentAt` goes: right behind its barrier (`sendNowBarrierOf`),
 * or, with none while nothing runs, ahead of the first message waiting, behind the requests before it.
 */
function priorityNowPlaceOf(state: AcpSessionState, isBusy: boolean, sentAt: number): number {
  const barrier = sendNowBarrierOf(state, sentAt);
  if (isBusy || barrier >= 0) {
    return barrier + 1;
  }
  const first = state.queuedActions.findIndex((action) => action.kind === "user");
  if (first < 0 || first > sentAt) {
    return sentAt;
  }
  return first;
}

/** Whether a message that will still run waits in the queue ahead of `place`: one no Stop and no withdrawal reached. */
function isMessageAhead(state: AcpSessionState, place: number): boolean {
  return state.queuedActions
    .slice(0, place)
    .some(
      (action) =>
        action.kind === "user" &&
        state.stoppedMessages?.has(action.uuid) !== true &&
        !state.cancellingMessageUuids.has(action.uuid),
    );
}

export {
  answerAsTypedChoice,
  forgetStop,
  isAnsweredAsStopped,
  isMessageAhead,
  isPersonsMessage,
  priorityNowPlaceOf,
  recordUnshownGone,
  sendNowBarrierOf,
  stopUnsentMessages,
};
