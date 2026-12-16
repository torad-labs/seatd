import { EMPTY_USAGE } from "./acp-control.policy.ts";
import { resultFrame } from "./acp-frames.policy.ts";
import { isInboxEntry, recordWithdrawal } from "./acp-inbox-cancel.service.ts";
import { contextWindowOf } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import { wasPresented } from "./acp-turn-prompt.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";
import { isTypedTurn } from "./acp-typed-turn.policy.ts";

/*
 * Stop for the messages a person sent that wait behind an open of `agy`: Desktop's `interrupt` while no turn runs
 * and `agy` is opening, or is to be opened, reaches every message of theirs not yet given to `agy`, queued or taken
 * by the action runner. Each is answered in its place in the queue with one result saying it was stopped, and `agy`
 * is never given it. A message sent after the Stop is not reached and runs once `agy` has opened. A Stop during a
 * running turn is the turn's alone (`interruptAcpTurn`): what waits behind that turn runs after it, as before. A
 * change of settings is not a message: one waiting for the open is made of the `agy` that opens.
 */

/**
 * How a turn `agy` stopped ends (`endPromptTurn`, `resultFrame`): a success result whose stop reason is `agy`'s
 * `cancelled`. Claude Code ends a stopped turn with an error instead; #90 decides that for both.
 */
const STOPPED_REASON = "cancelled";

/** A message the person typed: not a peer's, not a `seatd` inbox delivery, not one Desktop sends on its own. */
function isPersonsMessage(entry: QueuedUserAction): boolean {
  return entry.peerDelivery === undefined && !isInboxEntry(entry) && isTypedTurn(entry);
}

/**
 * Whether a Stop now is a running turn's: Desktop's, one `agy` began itself, a prompt it still holds, or a message
 * already given to `agy` whose turn has not ended (ending it, or giving it again to an `agy` opened in place of one
 * that was lost holding it).
 */
function isTurnBusy(state: AcpSessionState): boolean {
  return (
    state.isTurnRunning ||
    state.wakeup?.isSelfTurnActive() === true ||
    isPromptHeld(state) ||
    state.dispatching?.isGiven === true
  );
}

/** Desktop's `interrupt`: marks the person's messages that wait behind an open of `agy` as stopped. */
function stopUnsentMessages(state: AcpSessionState): void {
  const isOpening = state.live === undefined || state.liveOpening !== undefined;
  if (!isOpening || isTurnBusy(state)) {
    return;
  }
  const waiting: QueuedUserAction[] = [];
  if (state.dispatching !== undefined) {
    waiting.push(state.dispatching.entry);
  }
  for (const action of state.queuedActions) {
    if (action.kind === "user") {
      waiting.push(action);
    }
  }
  for (const entry of waiting.filter(isPersonsMessage)) {
    state.stoppedMessages ??= new Set();
    state.stoppedMessages.add(entry.uuid);
  }
}

/**
 * Called at each step before `agy` is given `entry`: a message a Stop reached is answered, once, with a result saying
 * it was stopped, and the caller goes no further with it. One taken from Desktop's queue and not yet shown is
 * recorded as gone from it, as a withdrawn one is.
 */
function isAnsweredAsStopped(state: AcpSessionState, entry: QueuedUserAction): boolean {
  if (state.stoppedMessages?.delete(entry.uuid) !== true) {
    return false;
  }
  if (state.isClosed) {
    return true;
  }
  if (entry.isQueued && !wasPresented(entry)) {
    recordWithdrawal(state, entry.uuid);
  }
  const sessionId = state.live?.sessionId ?? state.resumeSessionId ?? state.earlySessionId;
  state.deps.writeLine(
    resultFrame(
      { sessionId, uuid: (): string => state.deps.uuid() },
      {
        userMessageUuid: entry.uuid,
        stopReason: STOPPED_REASON,
        error: undefined,
        durationMs: 0,
        usage: EMPTY_USAGE,
        model: state.currentModel,
        window: contextWindowOf(state),
      },
    ),
  );
  return true;
}

/**
 * How far forward a Send Now may go in the queue, -1 for all the way: never past the mode change it waits for, nor
 * past a message a Stop reached, whose result comes first.
 */
function sendNowBarrierOf(state: AcpSessionState): number {
  return state.queuedActions.findLastIndex(
    (action) =>
      (action.kind === "control" && action.beginMode !== undefined) ||
      (action.kind === "user" && state.stoppedMessages?.has(action.uuid) === true),
  );
}

export { isAnsweredAsStopped, sendNowBarrierOf, stopUnsentMessages };
