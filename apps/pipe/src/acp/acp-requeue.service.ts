import { stringField } from "./acp-json.policy.ts";
import { putBackInQueue, reorderQueue } from "./acp-scheduler.service.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/* Where a message taken into a turn that did not take it in waits again. */

/** Given to `agy` before and let go of unread, it waits to be given again. */
function isHeldMessage(action: QueuedAction): action is QueuedUserAction {
  return action.kind === "user" && action.isGivenAgain === true;
}

function isStoppedMessage(state: AcpSessionState, action: QueuedAction): boolean {
  return action.kind === "user" && state.stoppedMessages?.has(action.uuid) === true;
}

/**
 * Puts a steered message `agy` did not read back ahead of waiting non-`now` user messages, behind a control queued
 * before them, keeping send order among them. One to run again goes ahead of the first message sent after it that is
 * neither stopped nor sent now, so it passes none of those waiting before that one; one a Stop reached only needs its
 * stopped answer, which belongs to the turn it was shown in, so it goes ahead of a `now` message sent after that turn.
 */
function requeueInSendOrder(state: AcpSessionState, entry: QueuedUserAction): void {
  state.interaction.requeue(entry.uuid, "given back");
  const order = entry.steerOrder ?? 0;
  const isStopped = isStoppedMessage(state, entry);
  const at = state.queuedActions.findIndex((queued) => {
    if (queued.kind !== "user") {
      return false;
    }
    if (!isStopped && (isStoppedMessage(state, queued) || stringField(queued.line, "priority") === "now")) {
      return false;
    }
    return queued.steerOrder === undefined || queued.steerOrder > order;
  });
  if (at < 0) {
    putBackInQueue(state, entry, { at: state.queuedActions.length });
  } else {
    putBackInQueue(state, entry, { at });
  }
}

/**
 * Puts messages a turn ended without `agy` taking in back in the queue, in the order sent. The answers a Stop owes the
 * messages it reached (`stoppedMessages`) go before one waiting to be given again already, up to the next other message.
 */
function requeueUntaken(state: AcpSessionState, entries: readonly QueuedUserAction[]): void {
  answerBeforeHeld(state);
  for (const entry of entries) {
    requeueInSendOrder(state, entry);
  }
}

function answerBeforeHeld(state: AcpSessionState): void {
  const { queuedActions } = state;
  const upToAnswers = queuedActions.slice(0, answersEndOf(state));
  const heldAt = upToAnswers.findIndex(isHeldMessage);
  if (heldAt < 0) {
    return;
  }
  const fromHeld = upToAnswers.slice(heldAt);
  reorderQueue(state, [
    ...queuedActions.slice(0, heldAt),
    ...fromHeld.filter((action) => isStoppedMessage(state, action)),
    ...fromHeld.filter((action) => !isStoppedMessage(state, action)),
    ...queuedActions.slice(upToAnswers.length),
  ]);
}

/** Where the last stopped message ahead of the first message that is neither stopped nor held ends in the queue. */
function answersEndOf(state: AcpSessionState): number {
  let end = 0;
  for (const [at, action] of state.queuedActions.entries()) {
    if (isStoppedMessage(state, action)) {
      end = at + 1;
    } else if (action.kind === "user" && !isHeldMessage(action)) {
      break;
    }
  }
  return end;
}

export { isHeldMessage, isStoppedMessage, requeueInSendOrder, requeueUntaken };
