import type { JsonRecord } from "./acp.types.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import { unsupportedReplyOf } from "./acp-desktop-commands.policy.ts";
import { closeOpenCardsForHuman } from "./acp-elicitation.service.ts";
import { yieldPlaceOf } from "./acp-inbox-steer.service.ts";
import { stringField } from "./acp-json.policy.ts";
import { isServedWhileAgyOpen, requestNameOf } from "./acp-request-decisions.policy.ts";
import { sendNowDecisionOf } from "./acp-send-now.policy.ts";
import type { SendNowPhase, SendNowPosition } from "./acp-send-now.types.ts";
import { carryServedChanges } from "./acp-served-change.service.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState, QueuedAction } from "./acp-session-mcp.service.ts";
import { isMessageAhead, isPersonsMessage, priorityNowPlaceOf } from "./acp-stop-unsent.service.ts";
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
 */

const APPLIED = "applied";
const TOO_LATE = "too_late";
const SERVED_KEYS: ReadonlySet<string> = new Set(["subtype", "message_uuid", "priority"]);

type Stop = "now" | "when-admitted" | "none";

/**
 * Queues `entry` as a message sent at priority "now" at `sentAt` in the queue (its end for a line just sent, its
 * place for one Send now moves): ahead of the messages waiting before it, never past a barrier among them
 * (`priorityNowPlaceOf`), behind the changes on their way to `agy` it was written after (`carryServedChanges`), and
 * never behind anything queued after it. `stop` is what it does to the work running:
 * stops it now, once its hooks or mode admit it (only that same work, `stopsFor`), or nothing. A message the runner
 * took for `agy` and has not given it yet is work about to run: stopped now, it is stopped as its turn starts.
 */
function enqueuePriorityNow(
  state: AcpSessionState,
  entry: QueuedUserAction,
  options: { readonly stop: Stop; readonly sentAt?: number },
): void {
  const { stop, sentAt = state.queuedActions.length } = options;
  const at = carryServedChanges(state, priorityNowPlaceOf(state, stop !== "none", sentAt), sentAt);
  const taken = takenMessageOf(state);
  let queued = entry;
  if (stop === "when-admitted") {
    queued = { ...entry, stopsFor: { work: state.dispatching?.entry } };
  } else if (stop === "now" && taken !== undefined) {
    queued = { ...entry, stopsFor: { work: taken, isAtStart: true } };
  }
  state.queuedActions.splice(at, 0, queued);
  if (stop === "now" && isTurnInProgress(state)) {
    interruptAcpTurn(state);
  }
}

/** The person's message `uuid` waiting in the queue, unless a Stop or a withdrawal reached it. */
function waitingMessageOf(state: AcpSessionState, uuid: string): QueuedUserAction | undefined {
  const found = state.queuedActions.find((action) => action.kind === "user" && action.uuid === uuid);
  if (found?.kind !== "user" || isReached(state, uuid) || !isPersonsMessage(found)) {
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
 * Where the message the runner took stands: next, unless a message sent now goes first: one it yields to, admitted
 * and waiting (`yieldPlaceOf`, as the runner decides it), or one an earlier Send now moved ahead of it while it was
 * taken, which owes its turn a stop (`stopsFor`). That one goes first whether or not its admission is in yet: the
 * taken message yields to it once it is, or has its turn stopped for it. The earlier Send now was answered `applied`
 * on that promise, so a later one on the taken message cannot also take effect in this turn.
 * Known gap, left open: a line Desktop sends at priority "now" while the message is taken carries no `stopsFor`, so
 * while its admission still waits on a mode change this reads "taken" and answers `applied`, and the taken message
 * then yields to it once it is admitted. Found by reading, never run: the session model sends no priority "now" line.
 * Yielding to messages not yet admitted would close it, but could move the taken message behind a mode change sent
 * after it, a worse trade.
 */
function takenPositionOf(
  state: AcpSessionState,
  taken: QueuedUserAction,
): Extract<SendNowPosition, "behind-message" | "taken"> {
  const isOwedStop = state.queuedActions.some(
    (action) => action.kind === "user" && action.stopsFor?.work === taken,
  );
  if (isOwedStop || yieldPlaceOf(state, taken) >= 0) {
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
  if (isMessageAhead(state, priorityNowPlaceOf(state, isBusy, sentAt))) {
    return "behind-message";
  }
  if (admission?.verdict?.kind === "block") {
    return "blocked";
  }
  if (isFree) {
    return "free";
  }
  if (!admission.progress.isAwaitingMode) {
    return "hooks-deciding";
  }
  if (!admission.hasPromptHooks) {
    return "behind-mode";
  }
  if (isModeHeldPastWork(state, sentAt)) {
    return "behind-waiting-mode-then-hooks";
  }
  return "behind-sent-mode-then-hooks";
}

/**
 * Whether `action`, ahead of a mode change in the queue, lets that change begin while the work runs, as the queue's
 * head is taken in a running turn (`releaseReadyHead`): another mode change begins, and a request served while `agy`
 * is open is served (`isServedWhileAgyOpen`, the route `canServeNow` reads). A message, or a request served only in
 * its turn, holds the change until the work ends. A change on its way to `agy` (`serving`) needs no check of its own:
 * only `serveQueuedControl` marks one, and only once `canServeNow` allowed it, so its route is already one of these.
 */
function givesWayMidTurn(action: QueuedAction): boolean {
  if (action.kind !== "control") {
    return false;
  }
  if (action.beginMode !== undefined) {
    return true;
  }
  const name = requestNameOf(action.request);
  return name !== undefined && isServedWhileAgyOpen(name);
}

/**
 * Whether the last mode change queued before `sentAt`, the one a message sent there waits for, still waits behind
 * something that holds it until the work running ends; with none, it begins as that work's turn starts, or has begun.
 */
function isModeHeldPastWork(state: AcpSessionState, sentAt: number): boolean {
  const before = state.queuedActions.slice(0, sentAt);
  const modeAt = before.findLastIndex(
    (action) => action.kind === "control" && action.beginMode !== undefined,
  );
  return modeAt >= 0 && !before.slice(0, modeAt).every(givesWayMidTurn);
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
 * message is `waiting` in the queue, or the one the runner has `taken`, or neither.
 */
function sendNowStopOf(
  state: AcpSessionState,
  named: { readonly waiting: QueuedUserAction | undefined; readonly taken: QueuedUserAction | undefined },
): Stop | undefined {
  // A message the runner took for `agy` is work about to run: Send now on another decides as it would once that runs.
  let phase: SendNowPhase = "idle";
  if (isTurnInProgress(state) || (named.waiting !== undefined && takenMessageOf(state) !== undefined)) {
    phase = "busy";
  }
  let position: SendNowPosition = "not-waiting";
  if (named.waiting !== undefined) {
    position = positionOf(state, named.waiting, phase === "busy");
  } else if (named.taken !== undefined) {
    position = takenPositionOf(state, named.taken);
  }
  const decision = sendNowDecisionOf(phase, position, state.deps.sendNowRows);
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

/**
 * Send now on a message that waits for a card, or that the runner took and would put back to wait for one, with no
 * work running to stop: the person sends it in place of answering,
 * as a message typed at priority "now" closes the cards (`closeOpenCardsForHuman`) and Claude Code's Send now stops the
 * turn its card belongs to. False when the cards stay open, as for a message no one typed: it still waits for them.
 */
function closesCardsFor(state: AcpSessionState, named: QueuedUserAction): boolean {
  if (state.pendingPermissions.size > 0) {
    closeOpenCardsForHuman(state, { ...named.line, priority: "now" });
  }
  return state.pendingPermissions.size === 0;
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
  let taken = takenMessageOf(state);
  if (taken?.uuid !== uuid || !isPersonsMessage(taken)) {
    taken = undefined;
  }
  const stop = sendNowStopOf(state, { waiting, taken });
  const named = waiting ?? taken;
  const isStillWaiting = stop === "none" && named !== undefined && !closesCardsFor(state, named);
  if (stop === undefined || (waiting === undefined && taken === undefined) || isStillWaiting) {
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
