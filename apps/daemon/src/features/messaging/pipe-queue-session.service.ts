import { INBOX_ACTION_REFUSAL, INBOX_HOLD, type InboxActionAnswer } from "@seatd/protocol/inbox";
import type { PipeMessage, PipeState } from "./pipe-queue-state.service.ts";
import type { PipeRead } from "./pipe-session.port.ts";
import { emit, hold } from "./turn-queue-answers.service.ts";
import { keepOrLog } from "./turn-queue-store.service.ts";

const WRITE_UNCONFIRMED = "write-unconfirmed";
const NEVER_SHOWN = "the launcher never said it wrote the line, and the transcript never showed it";
const NEVER_SHOWN_ACROSS_RESTART =
  "seatd restarted, and the transcript never showed the line it had handed over";

/** An action's refusal, keyed by the action's own name. */
function refusal(
  intent: "cancel" | "now",
  id: string,
  why: { readonly reason: string; readonly detail?: string | undefined },
): InboxActionAnswer {
  if (intent === "cancel") {
    return { cancel: id, receipt: "refused", ...why };
  }
  return { now: id, receipt: "refused", ...why };
}

/** The program took the message: a turn of its own began on it, or the running turn took it in. */
function enter(state: PipeState, message: PipeMessage, isSeatIdle: boolean): void {
  message.phase = "done";
  message.status = "entered";
  message.hold = undefined;
  // Watched for the length of one answer, so `settled` reaches whoever heard `entered`.
  message.isWatched = true;
  emit(state, message, { id: message.id, receipt: "entered", seatWasIdle: isSeatIdle });
  message.isWatched = false;
  emit(state, message, { id: message.id, receipt: "settled" });
  const { cancel, nowAsker } = message;
  message.cancel = undefined;
  message.nowAsker = undefined;
  cancel?.answer(refusal(message.cancelIntent, message.id, { reason: INBOX_ACTION_REFUSAL.alreadyEntered }));
  nowAsker?.answer({ now: message.id, receipt: "done" });
}

function endCancelled(state: PipeState, message: PipeMessage, detail?: string): void {
  message.phase = "done";
  message.status = "final";
  message.hold = undefined;
  // It reached the session's queue and the session let it go unrun: a cancel it took, or a Stop at the desk.
  emit(state, message, { id: message.id, receipt: "cancelled", left: "dropped", detail });
}

function endUnconfirmed(state: PipeState, message: PipeMessage, detail: string): void {
  const { cancel } = message;
  message.phase = "done";
  message.status = "final";
  message.hold = undefined;
  message.cancel = undefined;
  message.dequeue = "none";
  emit(state, message, { id: message.id, receipt: "uncertain", reason: WRITE_UNCONFIRMED, detail });
  cancel?.answer(refusal(message.cancelIntent, message.id, { reason: WRITE_UNCONFIRMED, detail }));
}

function dropped(state: PipeState, message: PipeMessage): void {
  endCancelled(state, message, "the session dropped it from its queue unrun");
  const { cancel } = message;
  message.cancel = undefined;
  if (message.cancelIntent === "cancel") {
    cancel?.answer({ cancel: message.id, receipt: "done" });
  } else {
    cancel?.answer(refusal("now", message.id, { reason: INBOX_ACTION_REFUSAL.alreadyFinal }));
  }
}

/** Native cancel infers withdrawal; Send now re-sends only after confirmed withdrawal and interrupts otherwise. */
function judgeCancel(state: PipeState, message: PipeMessage): void {
  const { cancel } = message;
  if (cancel === undefined) {
    return;
  }
  const isDroppedConfirmed = message.dequeue === "seen";
  const canInfer = message.target?.cancelScope === undefined && state.clock.now() >= cancel.judgeAt;
  if (!(isDroppedConfirmed || canInfer)) {
    return;
  }
  message.cancel = undefined;
  message.dequeue = "none";
  if (message.cancelIntent === "cancel") {
    endCancelled(state, message);
    cancel.answer({ cancel: message.id, receipt: "done" });
    return;
  }
  if (!isDroppedConfirmed) {
    message.phase = "inSession";
    message.isNow = true;
    message.nowAsker = cancel;
    message.shouldInterrupt = true;
    keepOrLog(state, message);
    state.isDirty = true;
    return;
  }
  message.nowAsker = cancel;
  promoteWithdrawn(state, message);
}

function promoteWithdrawn(state: PipeState, message: PipeMessage): void {
  message.uuid = state.newId();
  message.isNow = true;
  message.queuedSince = undefined;
  message.phase = "waiting";
  message.status = "waiting";
  message.write = "none";
  message.handedAt = undefined;
  message.ownMark = undefined;
  message.isRestoredInSession = false;
  // Its new uuid is stored before its line is handed over, and again with the `handed` mark.
  keepOrLog(state, message);
  state.isDirty = true;
}

/** A matching removal while the cancel is on the wire can arrive before the launcher acknowledges its write. */
function droppedOrTakenBack(state: PipeState, message: PipeMessage): void {
  if (message.phase === "cancelling" && (message.cancel !== undefined || message.dequeue !== "none")) {
    message.dequeue = "seen";
    judgeCancel(state, message);
    return;
  }
  dropped(state, message);
}

/**
 * Whether the transcript shows the message waiting in the program's queue. Claude Code writes the enqueue of a
 * prompt it holds without its words or its uuid, so for a line the launcher said it wrote, an enqueue that names no
 * message is taken as its own: the program is holding messages, and this one is neither begun nor taken in. A line
 * no launcher confirmed needs its own words shown, since an unnamed enqueue could be anyone's.
 */
function isShownQueued(message: PipeMessage, read: PipeRead): boolean {
  if (message.target?.cancelScope !== undefined) {
    return read.queuedUuids?.has(message.uuid) === true;
  }
  return read.queued.has(message.text) || (message.write === "written" && read.queuedUnnamed > 0);
}

function judgeOutcome(
  state: PipeState,
  message: PipeMessage,
  outcome: { readonly read: PipeRead; readonly hasLostTarget: boolean },
): boolean {
  const { read, hasLostTarget } = outcome;
  const isStarted = read.started.has(message.uuid);
  const isAbsorbed = read.absorbed.has(message.uuid);
  if (isStarted || isAbsorbed) {
    // Idle when a turn of its own began on it and it was never held: an enqueue seen a moment before is no wait.
    enter(state, message, isStarted && !isAbsorbed && message.hold === undefined);
    return true;
  }
  if (read.dropped.has(message.uuid)) {
    if (message.shouldRetryPromotion && read.withdrawn?.has(message.uuid) === true) {
      message.shouldRetryPromotion = false;
      promoteWithdrawn(state, message);
      return true;
    }
    if (message.target?.cancelScope !== undefined && read.withdrawn?.has(message.uuid) !== true) {
      dropped(state, message);
    } else {
      droppedOrTakenBack(state, message);
    }
    return true;
  }
  if (read.uncertain?.has(message.uuid) === true) {
    endUnconfirmed(state, message, "the bridge could not confirm whether the prompt entered");
    return true;
  }
  if (hasLostTarget) {
    endUnconfirmed(state, message, "the original bridge was replaced before confirming the message");
    return true;
  }
  return false;
}

/**
 * Whether the program began a message its transcript does not show yet: a command it runs itself, as `/compact`, is
 * recorded only once it is over. A scoped bridge's records say it themselves, so its word before them is no intake.
 */
function hasBegunUnrecorded(state: PipeState, message: PipeMessage): boolean {
  return message.target?.cancelScope === undefined && state.session.hasBegun(state.seat, message.uuid);
}

function neverShownDetail(message: PipeMessage): typeof NEVER_SHOWN | typeof NEVER_SHOWN_ACROSS_RESTART {
  if (message.isRestoredInSession) {
    return NEVER_SHOWN_ACROSS_RESTART;
  }
  return NEVER_SHOWN;
}

/** A native priority line can enqueue and then stop the old turn on its own. Never interrupt
 * on that first enqueue: wait for the profile's queue window and check intake again. */
function queued(state: PipeState, message: PipeMessage): void {
  if (
    message.isNow &&
    !message.isRestoredInSession &&
    message.hold === undefined &&
    message.target?.cancelScope === undefined
  ) {
    message.shouldInterrupt = true;
    state.isDirty = true;
  }
  hold(state, message, { reason: INBOX_HOLD.queuedMidTurn });
}

function judge(
  state: PipeState,
  message: PipeMessage,
  outcome: { readonly read: PipeRead; readonly hasLostTarget: boolean },
): void {
  if (judgeOutcome(state, message, outcome)) {
    return;
  }
  const { read } = outcome;
  if (isShownQueued(message, read)) {
    message.queuedSince ??= state.clock.now();
    message.unconfirmedUntil = undefined;
  }
  const hasBegun = hasBegunUnrecorded(state, message);
  if (message.phase === "cancelling") {
    if (hasBegun) {
      enter(state, message, message.hold === undefined);
      return;
    }
    if (message.target?.cancelScope === undefined && read.dequeued > 0 && message.dequeue === "watching") {
      message.dequeue = "seen";
    }
    judgeCancel(state, message);
    return;
  }
  const now = state.clock.now();
  const isQueued = message.queuedSince !== undefined && now - message.queuedSince >= message.queuedAfterMs;
  const isUnconfirmed = message.unconfirmedUntil !== undefined && now >= message.unconfirmedUntil;
  if (hasBegun && (message.isNow || isQueued || isUnconfirmed)) {
    enter(state, message, message.hold === undefined);
    return;
  }
  if (isQueued) {
    queued(state, message);
    return;
  }
  if (isUnconfirmed) {
    endUnconfirmed(state, message, neverShownDetail(message));
  }
}

/** A short-lived program can take its last turn and exit between observations. At exit only
 * exact intake evidence on the original transcript counts. No inference, cancellation or writes. */
function confirmAtExit(state: PipeState, message: PipeMessage): void {
  const { handedAt, uuid } = message;
  if (message.phase === "done" || handedAt?.path === undefined) {
    return;
  }
  try {
    const read = state.closingReader({
      from: handedAt,
      isPinnedToPath: true,
      uuids: [uuid],
      uuidOnly: [uuid],
      texts: [message.text],
    });
    if (read.started.has(uuid) || read.absorbed.has(uuid)) {
      enter(state, message, !read.absorbed.has(uuid) && message.hold === undefined);
    }
  } catch (error) {
    state.logger.warn("final pipe transcript read failed", { seat: state.seat, id: message.id, error });
  }
}

export { confirmAtExit, dropped, judge, refusal };
