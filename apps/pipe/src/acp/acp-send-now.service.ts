import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { type SendNowPhase, type SendNowPosition, sendNowDecisionOf } from "./acp-send-now.policy.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isMessageAhead, isPersonsMessage, priorityNowPlaceOf } from "./acp-stop-unsent.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Desktop's Send now on a message it already handed to the session: `update_queued_message` with `message_uuid` and
 * `priority: "now"`, answered at once with `response.outcome`, as the phase table decides (`acp-send-now.policy.ts`).
 * Desktop's `askReadNow` takes `applied` as done; for any other outcome on an `agy` session it waits for a lifecycle
 * notice this session does not send, so `applied` is the only answer that moves a message, and it is given exactly
 * when the message goes next and the work running is stopped for it. A message sent at priority "now" is queued the
 * same way (`enqueuePriorityNow`). A request for any other change is refused as one this session does not serve,
 * saying what it serves.
 */

const APPLIED = "applied";
const TOO_LATE = "too_late";
const SERVED_KEYS: ReadonlySet<string> = new Set(["subtype", "message_uuid", "priority"]);

type Stop = "now" | "when-admitted" | "none";

/**
 * Queues `entry` as a message sent at priority "now" at `sentAt` in the queue (its end for a line just sent, its
 * place for one Send now moves): ahead of the messages waiting before it, never past a barrier among them
 * (`priorityNowPlaceOf`), and never behind anything queued after it. `stop` is what it does to the work running:
 * stops it now, once its hooks or mode admit it (only that same work, `stopsFor`), or nothing.
 */
function enqueuePriorityNow(
  state: AcpSessionState,
  entry: QueuedUserAction,
  options: { readonly stop: Stop; readonly sentAt?: number },
): void {
  const { stop, sentAt = state.queuedActions.length } = options;
  const at = priorityNowPlaceOf(state, stop !== "none", sentAt);
  let queued = entry;
  if (stop === "when-admitted") {
    queued = { ...entry, stopsFor: { work: state.dispatching?.entry } };
  }
  state.queuedActions.splice(at, 0, queued);
  if (stop === "now") {
    interruptAcpTurn(state);
  }
}

/** The person's message `uuid` waiting in the queue, unless a Stop or a withdrawal reached it. */
function waitingMessageOf(state: AcpSessionState, uuid: string): QueuedUserAction | undefined {
  const found = state.queuedActions.find((action) => action.kind === "user" && action.uuid === uuid);
  const isReached = state.stoppedMessages?.has(uuid) === true || state.cancellingMessageUuids.has(uuid);
  if (found?.kind !== "user" || isReached || !isPersonsMessage(found)) {
    return undefined;
  }
  return found;
}

/** Where `waiting` stands for Send now (`SendNowPosition`), were it moved as far as a message sent now goes. */
function positionOf(
  state: AcpSessionState,
  waiting: QueuedUserAction,
  isBusy: boolean,
): Exclude<SendNowPosition, "not-waiting"> {
  const sentAt = state.queuedActions.indexOf(waiting);
  const admission = state.hookState.admissions.get(waiting.line);
  const isFree = admission === undefined || admission.verdict?.kind === "allow";
  // The message the runner took goes first: it may be past the point where it yields to one sent now.
  if (
    state.dispatching?.phase === "taken" ||
    isMessageAhead(state, priorityNowPlaceOf(state, isBusy, sentAt))
  ) {
    return "behind-message";
  }
  if (isFree) {
    return "free";
  }
  if (admission.verdict?.kind === "block") {
    return "blocked";
  }
  if (!admission.progress.isAwaitingMode) {
    return "hooks-deciding";
  }
  if (admission.hasPromptHooks) {
    return "behind-mode-then-hooks";
  }
  return "behind-mode";
}

/** Queues `waiting` again as a message sent at priority "now", its hooks' admission kept. */
function sendWaitingNow(state: AcpSessionState, waiting: QueuedUserAction, stop: Stop): void {
  const sentAt = state.queuedActions.indexOf(waiting);
  state.queuedActions.splice(sentAt, 1);
  const line: JsonRecord = { ...waiting.line, priority: "now" };
  const admission = state.hookState.admissions.get(waiting.line);
  if (admission !== undefined) {
    state.hookState.admissions.set(line, admission);
  }
  enqueuePriorityNow(state, { ...waiting, line }, { stop, sentAt });
  state.kickActions();
}

/** What Send now on `waiting` does, as the table decides: the stop it makes, or none when it is too late to move it. */
function sendNowStopOf(state: AcpSessionState, waiting: QueuedUserAction | undefined): Stop | undefined {
  let phase: SendNowPhase = "idle";
  if (state.isTurnRunning || state.wakeup?.isSelfTurnActive() === true || isPromptHeld(state)) {
    phase = "busy";
  }
  let position: SendNowPosition = "not-waiting";
  if (waiting !== undefined) {
    position = positionOf(state, waiting, phase === "busy");
  }
  const decision = sendNowDecisionOf(phase, position);
  if (decision === "too-late") {
    return undefined;
  }
  if (decision === "next-stop-running") {
    return "now";
  }
  if (decision === "next-stop-when-admitted") {
    return "when-admitted";
  }
  return "none";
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
  const stop = sendNowStopOf(state, waiting);
  if (waiting === undefined || stop === undefined) {
    state.deps.writeLine(controlOk(requestId, { outcome: TOO_LATE }));
    return;
  }
  sendWaitingNow(state, waiting, stop);
  state.deps.writeLine(controlOk(requestId, { outcome: APPLIED }));
}

export { enqueuePriorityNow, handleSendNowControl };
