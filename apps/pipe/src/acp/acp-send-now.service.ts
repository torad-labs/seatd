import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { enqueuePriorityNow } from "./acp-session-turn.service.ts";
import { isPersonsMessage } from "./acp-stop-unsent.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Desktop's Send now on a message it already handed to the session: `update_queued_message` with `message_uuid` and
 * `priority: "now"`, answered at once with `response.outcome`. Desktop's `askReadNow` takes `applied` as done; for any
 * other outcome on an `agy` session it waits for a lifecycle notice this session does not send, so `applied` is the
 * only answer that moves a message, and it is given exactly when one is moved. Served as a message sent at priority
 * "now" is (`enqueuePriorityNow`):
 * - a person's message still waiting here goes ahead of the messages waiting before it, never past a mode change it
 *   waits for nor a message a Stop reached, and never behind anything sent after it, and the work `agy` is doing
 *   (Desktop's turn, one `agy` began itself, a prompt it still holds) is stopped for it: `applied`;
 * - a message `agy` was already given, one the action runner has taken, one a Stop or a withdrawal reached, one that
 *   is not the person's, and one this session never held (still held by the launcher behind a model switch or a
 *   clear) has nothing more to do here: `too_late`. `agy` reads a message steered into its turn at its next step, and
 *   Send now does not cut the step it is in short.
 * A request for any other change is refused as one this session does not serve, saying what it serves.
 */

const APPLIED = "applied";
const TOO_LATE = "too_late";
const SERVED_KEYS: ReadonlySet<string> = new Set(["subtype", "message_uuid", "priority"]);

/** The person's message `uuid` waiting in the queue, unless a Stop or a withdrawal reached it. */
function waitingMessageOf(state: AcpSessionState, uuid: string): QueuedUserAction | undefined {
  const found = state.queuedActions.find((action) => action.kind === "user" && action.uuid === uuid);
  const isReached = state.stoppedMessages?.has(uuid) === true || state.cancellingMessageUuids.has(uuid);
  if (found?.kind !== "user" || isReached || !isPersonsMessage(found)) {
    return undefined;
  }
  return found;
}

/** Queues `waiting` again as a message sent at priority "now", its hooks' admission kept. */
function sendWaitingNow(state: AcpSessionState, waiting: QueuedUserAction): void {
  if (stringField(waiting.line, "priority") === "now") {
    return;
  }
  const sentAt = state.queuedActions.indexOf(waiting);
  state.queuedActions.splice(sentAt, 1);
  const line: JsonRecord = { ...waiting.line, priority: "now" };
  const admission = state.hookState.admissions.get(waiting.line);
  if (admission !== undefined) {
    state.hookState.admissions.set(line, admission);
  }
  const isBusy = state.isTurnRunning || state.wakeup?.isSelfTurnActive() === true || isPromptHeld(state);
  enqueuePriorityNow(state, { ...waiting, line }, { isBusy, sentAt });
  state.kickActions();
}

function handleSendNowControl(state: AcpSessionState, requestId: string, request: JsonRecord): void {
  const uuid = stringField(request, "message_uuid");
  if (uuid === undefined || uuid.length === 0) {
    state.deps.writeLine(
      controlError(requestId, "update_queued_message: message_uuid must be a non-empty string"),
    );
    return;
  }
  const isOtherChange =
    stringField(request, "priority") !== "now" || Object.keys(request).some((key) => !SERVED_KEYS.has(key));
  if (isOtherChange) {
    state.deps.writeLine(
      unsupportedReplyOf(
        requestId,
        'update_queued_message is not offered on agy for this change: it serves only priority "now" (Send now)',
      ),
    );
    return;
  }
  const waiting = waitingMessageOf(state, uuid);
  if (waiting === undefined) {
    state.deps.writeLine(controlOk(requestId, { outcome: TOO_LATE }));
    return;
  }
  sendWaitingNow(state, waiting);
  state.deps.writeLine(controlOk(requestId, { outcome: APPLIED }));
}

export { handleSendNowControl };
