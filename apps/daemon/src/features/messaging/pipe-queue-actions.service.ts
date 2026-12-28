import { INBOX_ACTION_REFUSAL, type InboxActionAnswer } from "@seatd/protocol/inbox";
import { serially, writeWhileCurrent } from "./pipe-queue-advance.service.ts";
import { look } from "./pipe-queue-look.service.ts";
import { dropped, endUnconfirmed, refusal } from "./pipe-queue-session.service.ts";
import type { PipeMessage, PipeState } from "./pipe-queue-state.service.ts";
import { unwritten } from "./pipe-queue-write.service.ts";
import type { PipeTaskStop, PipeWrite } from "./pipe-session.port.ts";
import { unheldReason } from "./turn-queue-admission.service.ts";
import { emit } from "./turn-queue-answers.service.ts";
import { keep, keepOrLog, STORE_FAILED } from "./turn-queue-store.service.ts";

const ALREADY_ENTERED = "already-entered";
const ALREADY_FINAL = "already-final";
const NO_INTERRUPT = "no-interrupt";

/** Waits for the pass in flight, so an action is decided on what its writes came to. */
async function afterPass(state: PipeState): Promise<void> {
  const { busy } = state;
  if (busy === undefined) {
    return;
  }
  await busy;
  await afterPass(state);
}

function tooLate(message: PipeMessage): typeof ALREADY_FINAL | typeof ALREADY_ENTERED {
  if (message.status === "final") {
    return ALREADY_FINAL;
  }
  return ALREADY_ENTERED;
}

/**
 * Writes the program's cancel for a message in its queue. The transcript is read to its end first, so a message
 * already shown taken is refused with no cancel written, and a dequeue read afterwards came after the cancel went.
 */
async function sendCancel(state: PipeState, message: PipeMessage): Promise<PipeWrite | undefined> {
  return await serially(state, async (): Promise<PipeWrite | undefined> => {
    if (state.isEnded || state.isCurrent?.() === false) {
      return undefined;
    }
    look(state);
    if (message.phase !== "cancelling") {
      return undefined;
    }
    message.dequeue = "watching";
    return await state.session.cancel(state.seat, message.uuid, { target: message.target });
  });
}

/**
 * seatd's cancel never reached the program. A drop the transcript showed while it was being written was then the
 * session's own, as a Stop at the desk, and the read is already past it: the message ends dropped. Otherwise it is
 * still in the session's queue, as before the cancel.
 */
function cancelNotWritten(
  state: PipeState,
  message: PipeMessage,
  written: Exclude<PipeWrite, { readonly settleMs: number }>,
): InboxActionAnswer {
  const { cancelIntent } = message;
  if (message.dequeue === "seen") {
    message.dequeue = "none";
    dropped(state, message);
    return refusal(cancelIntent, message.id, { reason: ALREADY_FINAL });
  }
  if (message.target?.cancelScope !== undefined) {
    const detail = unwritten(written).detail ?? "the cancel did not reach the original bridge";
    endUnconfirmed(state, message, detail);
    return refusal(cancelIntent, message.id, { reason: "write-unconfirmed", detail });
  }
  message.phase = "inSession";
  message.dequeue = "none";
  keepOrLog(state, message);
  return refusal(cancelIntent, message.id, unwritten(written));
}

/**
 * Stores a change to a message before seatd acts on it: a cancel about to be written, or a place ahead. A store that
 * refuses it leaves the message as it was, and the action is refused `store-failed`.
 */
function storeChange(
  state: PipeState,
  message: PipeMessage,
  change: Partial<Pick<PipeMessage, "phase" | "cancelIntent" | "isNow">>,
): boolean {
  const before = { phase: message.phase, cancelIntent: message.cancelIntent, isNow: message.isNow };
  Object.assign(message, change);
  try {
    keep(state, message);
    return true;
  } catch (error) {
    Object.assign(message, before);
    state.logger.error("the turn inbox could not store an action, so it is refused", {
      seat: state.seat,
      id: message.id,
      error,
    });
    return false;
  }
}

/** What an action came to, as the answer of one of `intent` that waited for it: a message taken back is sent no more. */
function answerAs(
  intent: "cancel" | "now",
  message: PipeMessage,
  answer: InboxActionAnswer,
): InboxActionAnswer {
  if (answer.receipt === "refused") {
    // The original won the race. Send now has reached its goal; Cancel has not.
    if (intent === "now" && message.target?.cancelScope !== undefined && answer.reason === ALREADY_ENTERED) {
      return { now: message.id, receipt: "done" };
    }
    return refusal(intent, message.id, { reason: answer.reason, detail: answer.detail });
  }
  if (intent === "now" && "cancel" in answer) {
    return refusal("now", message.id, { reason: ALREADY_FINAL });
  }
  return answer;
}

/**
 * Asks the program for a message in its queue back, for a cancel or a Send now. While that is judged a second action on
 * the message joins it rather than being refused. A cancel takes a Send now over, so a message taken back ends there
 * and is not sent again; a Send now leaves a cancel as it is, and hears the message is final once it took effect.
 */
async function takeBack(
  state: PipeState,
  message: PipeMessage,
  intent: "cancel" | "now",
): Promise<InboxActionAnswer> {
  if (message.phase !== "cancelling") {
    message.takenBack = writeCancel(state, message, intent);
  } else if (
    intent === "cancel" &&
    message.cancelIntent === "now" &&
    !storeChange(state, message, { cancelIntent: "cancel" })
  ) {
    return refusal(intent, message.id, { reason: STORE_FAILED });
  }
  if (message.takenBack === undefined) {
    throw new Error("a message is being taken back by no action");
  }
  return answerAs(intent, message, await message.takenBack);
}

/**
 * Writes the program's cancel for a message in its queue. The answer waits until the transcript is judged: a message
 * the program shows taken is refused `already-entered`; one it shows leave its queue, or never shows taken within the
 * settle time, was taken back, which a cancel answers `done` and a Send now follows with the message again.
 */
async function writeCancel(
  state: PipeState,
  message: PipeMessage,
  intent: "cancel" | "now",
): Promise<InboxActionAnswer> {
  if (!storeChange(state, message, { phase: "cancelling", cancelIntent: intent })) {
    return refusal(intent, message.id, { reason: STORE_FAILED });
  }
  const written = await sendCancel(state, message);
  if (
    state.isEnded ||
    state.isCurrent?.() === false ||
    written === undefined ||
    message.phase !== "cancelling"
  ) {
    message.dequeue = "none";
    const last = message.answers.at(-1);
    if (last?.receipt === "uncertain") {
      return refusal(message.cancelIntent, message.id, { reason: last.reason, detail: last.detail });
    }
    return refusal(message.cancelIntent, message.id, { reason: tooLate(message) });
  }
  if (
    written.kind !== "written" &&
    written.kind !== "unconfirmed" &&
    (written.kind !== "noLine" ||
      message.cancelIntent !== "now" ||
      message.target?.cancelScope !== undefined ||
      message.dequeue === "seen")
  ) {
    return cancelNotWritten(state, message, written);
  }
  let settleMs = 0;
  if (written.kind === "written" || written.kind === "unconfirmed") {
    ({ settleMs } = written);
  }
  const judgeAt = state.clock.now() + settleMs;
  return await new Promise((answer: (answered: InboxActionAnswer) => void) => {
    message.cancel = { judgeAt, answer };
    // Preserve that the cancel may have reached the program; recovery never resends a cancelling row.
    keepOrLog(state, message);
    state.lookSoon();
  });
}

function cancelWaiting(
  state: PipeState,
  message: PipeMessage,
): { readonly cancel: string; readonly receipt: "done" } {
  message.phase = "done";
  message.status = "final";
  message.hold = undefined;
  emit(state, message, { id: message.id, receipt: "cancelled", left: "none" });
  const { nowAsker } = message;
  message.nowAsker = undefined;
  nowAsker?.answer(refusal("now", message.id, { reason: ALREADY_FINAL }));
  return { cancel: message.id, receipt: "done" };
}

/** `cancel`: a message not yet written ends at once; one in the session is asked back from the program. */
async function cancelOf(state: PipeState, id: string): Promise<InboxActionAnswer> {
  await afterPass(state);
  if (state.isEnded || state.isCurrent?.() === false) {
    return refusal("cancel", id, { reason: "seat-gone" });
  }
  const message = state.byId.get(id);
  if (message === undefined) {
    return refusal("cancel", id, { reason: unheldReason(state, id) });
  }
  switch (message.phase) {
    case "waiting":
      return cancelWaiting(state, message);
    case "inSession":
    case "cancelling":
      return await takeBack(state, message, "cancel");
    case "sending":
      throw new Error("a message is handed over only during a pass, and the pass was waited for");
    case "done":
      return refusal("cancel", id, { reason: tooLate(message) });
    default: {
      const unreachable: never = message.phase;
      throw new Error(`unreachable pipe phase ${String(unreachable)}`);
    }
  }
}

/**
 * `now`, as Claude Desktop's Send now: a message not yet written goes ahead of the running turn when it goes; one in
 * the program's queue is taken back and sent again ahead of it, and answered once that line is written.
 */
async function nowOf(state: PipeState, id: string): Promise<InboxActionAnswer> {
  await afterPass(state);
  if (state.isEnded || state.isCurrent?.() === false) {
    return refusal("now", id, { reason: "seat-gone" });
  }
  const message = state.byId.get(id);
  if (message === undefined) {
    return refusal("now", id, { reason: unheldReason(state, id) });
  }
  switch (message.phase) {
    case "waiting":
      if (!storeChange(state, message, { isNow: true })) {
        return refusal("now", id, { reason: STORE_FAILED });
      }
      return { now: id, receipt: "done" };
    case "inSession":
    case "cancelling":
      return await takeBack(state, message, "now");
    case "sending":
      throw new Error("a message is handed over only during a pass, and the pass was waited for");
    case "done":
      return refusal("now", id, { reason: tooLate(message) });
    default: {
      const unreachable: never = message.phase;
      throw new Error(`unreachable pipe phase ${String(unreachable)}`);
    }
  }
}

/** `stop`: the program's interrupt, written; what it stopped is the program's to say on its output. */
async function stopOf(state: PipeState): Promise<InboxActionAnswer> {
  const written = await serially(state, () =>
    writeWhileCurrent(state, () => state.session.interrupt(state.seat)),
  );
  if (written.kind === "written" || written.kind === "unconfirmed") {
    return { stop: true, receipt: "done" };
  }
  if (written.kind === "noLine") {
    return { stop: true, receipt: "refused", reason: NO_INTERRUPT };
  }
  return { stop: true, receipt: "refused", ...unwritten(written) };
}

const TASK_REFUSAL: Readonly<Record<Exclude<PipeTaskStop["kind"], "stopped">, string>> = {
  unsupported: INBOX_ACTION_REFUSAL.noTaskStop,
  refused: INBOX_ACTION_REFUSAL.taskRefused,
  unsent: INBOX_ACTION_REFUSAL.taskStopUnsent,
  unconfirmed: INBOX_ACTION_REFUSAL.taskStopUnconfirmed,
};

/** `stopTask`: one background task ended by the program itself, answered with what the program said. */
async function stopTaskOf(state: PipeState, task: string): Promise<InboxActionAnswer> {
  const stopped = await state.session.stopTask(state.seat, task);
  if (stopped.kind === "stopped") {
    return { stopTask: task, receipt: "done" };
  }
  return { stopTask: task, receipt: "refused", reason: TASK_REFUSAL[stopped.kind], detail: stopped.detail };
}

export { cancelOf, nowOf, stopOf, stopTaskOf };
