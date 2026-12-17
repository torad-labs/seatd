import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { stringField } from "./acp-json.policy.ts";
import { sendNowDecisionOf } from "./acp-send-now.policy.ts";
import type { SendNowPhase, SendNowPosition } from "./acp-send-now.types.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isMessageAhead, isStoppable, priorityNowPlaceOf } from "./acp-stop-unsent.service.ts";
import { isTurnInProgress } from "./acp-turn-progress.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Desktop's Send now on a message it already handed to the session: `update_queued_message` with `message_uuid` and
 * `priority: "now"`, answered at once with `response.outcome`, as the phase table decides (`acp-send-now.policy.ts`).
 * Desktop's `askReadNow` takes `applied` as done; for any other outcome on an `agy` session it waits for a lifecycle
 * notice this session does not send, so `applied` is the only answer that moves a message, and it is given exactly
 * when the message goes next and the work running is stopped for it. A message sent at priority "now" is queued the
 * same way (`enqueuePriorityNow`). A request for any other change is refused as one this session does not serve,
 * saying what it serves.
 *
 * A message `agy` was given and has not read yet is answered `too_late`, and nothing is stopped for it: `agy` reads it
 * when the step it is in ends, and nothing makes it read sooner. Stopping the step (`session/cancel`) kills every
 * command `agy` runs in the background and leaves the message unread in `agy`'s own queue until the next prompt (agy
 * 1.5.32), and giving it again then would have `agy` read it twice. Desktop shows the message as sent until its echo,
 * which comes at `agy`'s read (`acp-steer-read.service.ts`). So does one `agy` holds unread after a Stop
 * (`isHeldByAgy`), which runs next.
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
  if (found?.kind !== "user" || isReached(state, uuid) || !isStoppable(found)) {
    return undefined;
  }
  return found;
}

function isReached(state: AcpSessionState, uuid: string): boolean {
  return state.stoppedMessages?.has(uuid) === true || state.cancellingMessageUuids.has(uuid);
}

/** The message the runner took and has not given `agy` yet, unless a Stop or a withdrawal reached it. */
function takenMessageOf(state: AcpSessionState): QueuedUserAction | undefined {
  const { dispatching } = state;
  if (dispatching?.phase !== "taken" || isReached(state, dispatching.entry.uuid)) {
    return undefined;
  }
  return dispatching.entry;
}

/**
 * Where the message the runner took stands: next, unless a message sent now waits, which it yields to (`taken`, or
 * `behind-message`).
 */
function takenPositionOf(state: AcpSessionState): Extract<SendNowPosition, "behind-message" | "taken"> {
  const isNowWaiting = state.queuedActions.some(
    (action) =>
      action.kind === "user" &&
      stringField(action.line, "priority") === "now" &&
      !isReached(state, action.uuid),
  );
  if (isNowWaiting) {
    return "behind-message";
  }
  return "taken";
}

/** Where `waiting` stands for Send now (`SendNowPosition`), were it moved as far as a message sent now goes. */
function positionOf(
  state: AcpSessionState,
  waiting: QueuedUserAction,
  isBusy: boolean,
): Exclude<SendNowPosition, "not-waiting" | "taken"> {
  const sentAt = state.queuedActions.indexOf(waiting);
  const admission = state.hookState.admissions.get(waiting.line);
  const isFree = admission === undefined || admission.verdict?.kind === "allow";
  // The message the runner took goes first: it may be past the point where it yields to one sent now.
  if (
    takenMessageOf(state) !== undefined ||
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
  if (!admission.hasPromptHooks) {
    return "behind-mode";
  }
  const isModeWaiting = state.queuedActions
    .slice(0, sentAt)
    .some((action) => action.kind === "control" && action.beginMode !== undefined);
  if (isModeWaiting) {
    return "behind-waiting-mode-then-hooks";
  }
  return "behind-sent-mode-then-hooks";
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

/**
 * What Send now on the message `uuid` does, as the table decides: the stop it makes, or none when it is too late. The
 * message is `waiting` in the queue, or the one the runner took (`isTaken`), or neither.
 */
function sendNowStopOf(
  state: AcpSessionState,
  named: { readonly waiting: QueuedUserAction | undefined; readonly isTaken: boolean },
): Stop | undefined {
  let phase: SendNowPhase = "idle";
  if (isTurnInProgress(state)) {
    phase = "busy";
  }
  let position: SendNowPosition = "not-waiting";
  if (named.waiting !== undefined) {
    position = positionOf(state, named.waiting, phase === "busy");
  } else if (named.isTaken) {
    position = takenPositionOf(state);
  }
  const decide = state.deps.sendNowDecisionOf ?? sendNowDecisionOf;
  const decision = decide(phase, position);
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
  const taken = takenMessageOf(state);
  const isTaken = taken?.uuid === uuid && isStoppable(taken);
  const stop = sendNowStopOf(state, { waiting, isTaken });
  if (stop === undefined || !(waiting !== undefined || isTaken)) {
    state.deps.writeLine(controlOk(requestId, { outcome: TOO_LATE }));
    return;
  }
  if (waiting !== undefined) {
    sendWaitingNow(state, waiting, stop);
  } else if (stop === "now") {
    // The message the runner took is already next: only the work running is stopped for it.
    interruptAcpTurn(state);
  }
  state.deps.writeLine(controlOk(requestId, { outcome: APPLIED }));
}

export { enqueuePriorityNow, handleSendNowControl };
