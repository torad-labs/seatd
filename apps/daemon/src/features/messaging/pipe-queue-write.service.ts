import type { PipeTarget } from "#kernel/pipe-target.ts";
import type { PipeMessage, PipeState } from "./pipe-queue-state.service.ts";
import {
  type AdmissionTarget,
  ANY_PROGRAM,
  admissionTargetOf,
  isForAnyProgram,
} from "./pipe-queue-targets.policy.ts";
import type { PipeLineWait, PipeMark, PipeWrite } from "./pipe-session.port.ts";
import { emitStored, hold, refuse } from "./turn-queue-answers.service.ts";
import { keep, keepOrLog } from "./turn-queue-store.service.ts";

const ENTRY_FAILED = "entry-failed";
const NO_PIPE_INBOX = "no-pipe-inbox";

/** Runs one write after every write before it: the launcher takes one line of a seat at a time. */
function serially<Answer>(state: PipeState, write: () => Promise<Answer>): Promise<Answer> {
  const before = state.writing;
  let release = (): void => undefined;
  state.writing = new Promise<void>((resolve) => {
    release = resolve;
  });
  return before.then(async () => {
    try {
      return await write();
    } finally {
      release();
    }
  });
}

function writeWhileCurrent(state: PipeState, write: () => Promise<PipeWrite>): Promise<PipeWrite> {
  if (state.isEnded || state.isCurrent?.() === false) {
    return Promise.resolve({ kind: "notTaken", reason: "the queue no longer drives this seat" });
  }
  return write();
}

function unwritten(written: Exclude<PipeWrite, { readonly settleMs: number }>): {
  readonly reason: string;
  readonly detail?: string | undefined;
} {
  if (written.kind === "notTaken") {
    return { reason: ENTRY_FAILED, detail: written.reason };
  }
  return { reason: NO_PIPE_INBOX, detail: "the program's profile names no pipeInbox lines" };
}

/** The messages waiting to go, those sent ahead first, then as they came. */
function waitingOrder(state: PipeState): PipeMessage[] {
  const waiting = state.messages.filter((message) => message.phase === "waiting");
  return [...waiting.filter((message) => message.isNow), ...waiting.filter((message) => !message.isNow)];
}

function errorReason(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return "pipe send raised an error";
}

/** Holds the head and everything waiting behind it for what the head waits for. */
function holdWaiting(state: PipeState, why: { readonly reason: string; readonly detail: string }): void {
  for (const message of waitingOrder(state)) {
    hold(state, message, why);
  }
}

/** Lets every waiting message go to whichever program runs, and stores that. */
function releaseWaiting(state: PipeState): void {
  for (const message of waitingOrder(state)) {
    if (!isForAnyProgram(message)) {
      Object.assign(message, ANY_PROGRAM);
      keepOrLog(state, message);
    }
  }
}

/** Whether the launcher handed the message back and it has not gone in since, though it may be offered again just now. */
function isHandedBack(message: PipeMessage): boolean {
  if (message.phase === "sending") {
    return isForAnyProgram(message.offeredFor);
  }
  return message.phase === "waiting" && isForAnyProgram(message);
}

/**
 * The program a message sent now is for: the one that runs, or whichever runs once it goes in, when it comes behind one
 * the launcher handed back.
 */
function newMessageTargetOf(state: PipeState): AdmissionTarget {
  if (state.messages.some(isHandedBack)) {
    return ANY_PROGRAM;
  }
  return admissionTargetOf(state);
}

/**
 * Puts back a message whose line the launcher did not take but may take later: nothing of it was written, so it waits
 * and is offered again to whom it was for before this attempt, `offeredFor`. What the launcher handed back goes in after
 * what made it wait, so from then on it is for whichever program runs, as a message typed at the desk is, and so is
 * every message waiting with it.
 */
function putBack(
  state: PipeState,
  message: PipeMessage,
  why: {
    readonly wait: PipeLineWait;
    readonly reason: string;
    readonly isHandedBack?: true | undefined;
  },
): void {
  message.phase = "waiting";
  message.status = "waiting";
  message.write = "none";
  message.handedAt = undefined;
  if (why.isHandedBack === true) {
    Object.assign(message, ANY_PROGRAM);
  } else {
    Object.assign(message, message.offeredFor);
  }
  // Stored even when its hold is the one it already had, so a restarted daemon offers it again.
  keepOrLog(state, message);
  if (isForAnyProgram(message)) {
    releaseWaiting(state);
  }
  holdWaiting(state, { reason: why.wait, detail: why.reason });
}

function settleSend(state: PipeState, message: PipeMessage, written: PipeWrite): boolean {
  const asker = message.nowAsker;
  message.nowAsker = undefined;
  if (written.kind === "written" || written.kind === "unconfirmed") {
    message.phase = "inSession";
    message.write = written.kind;
    message.hold = undefined;
    message.unconfirmedUntil = undefined;
    message.queuedAfterMs = written.queuedAfterMs;
    if (written.kind === "unconfirmed") {
      message.unconfirmedUntil = state.clock.now() + written.settleMs;
    }
    keepOrLog(state, message);
    asker?.answer({ now: message.id, receipt: "done" });
    return true;
  }
  if (written.kind === "notTaken" && written.wait !== undefined) {
    putBack(state, message, { ...written, wait: written.wait });
    // A Send now that waits keeps its place ahead, as one asked of a message that was waiting does.
    asker?.answer({ now: message.id, receipt: "done" });
    return false;
  }
  const why = unwritten(written);
  const isStored = refuse(state, message, why);
  if (isStored) {
    message.phase = "done";
  } else {
    message.phase = "waiting";
  }
  asker?.answer({ now: message.id, receipt: "refused", ...why });
  return isStored;
}

/** After Send now, move any remaining foreground tools the profile knows how to detach. */
async function detachRunning(state: PipeState, target: PipeTarget | undefined): Promise<void> {
  const toolUses = state.session.running(state.seat, { target });
  const written = await Promise.all(
    toolUses.map((toolUse) =>
      serially(state, () =>
        writeWhileCurrent(state, () => state.session.detach(state.seat, toolUse, { target })),
      ).catch((error: unknown): undefined => {
        state.logger.warn("pipe inbox detach raised an error", { seat: state.seat, toolUse, error });
      }),
    ),
  );
  for (const [index, toolUse] of toolUses.entries()) {
    state.logger.info("pipe inbox moved a running tool to the background", {
      seat: state.seat,
      toolUse,
      written: written[index]?.kind,
    });
  }
}

/** Persist the handed mark, whom the line goes to and the first entering receipt before it is offered (doc 35 section 4). */
function markHanded(
  state: PipeState,
  message: PipeMessage,
  handed: { readonly mark: PipeMark; readonly to: AdmissionTarget },
): boolean {
  const before = {
    phase: message.phase,
    status: message.status,
    write: message.write,
    handedAt: message.handedAt,
    target: message.target,
    targetGeneration: message.targetGeneration,
  };
  message.phase = "sending";
  message.status = "entering";
  message.write = "handed";
  message.handedAt = handed.mark;
  message.offeredFor = { target: before.target, targetGeneration: before.targetGeneration };
  Object.assign(message, handed.to);
  try {
    if (message.answers.some((answer) => answer.receipt === "entering")) {
      keep(state, message);
    } else {
      emitStored(state, message, { id: message.id, receipt: "entering" });
    }
    return true;
  } catch (error) {
    Object.assign(message, before);
    state.logger.error("the turn inbox could not store a line's mark, so it was not handed over", {
      seat: state.seat,
      id: message.id,
      error,
    });
    return false;
  }
}

/**
 * The program an unhanded message goes to now. One the launcher handed back goes to whichever runs. Any other goes to
 * the one its generation runs now, which is a later one too when the launcher said the replacement goes on with the
 * same conversation.
 */
function recipientOf(state: PipeState, message: PipeMessage): AdmissionTarget | "waiting" | "gone" {
  const { target, targetGeneration } = message;
  if (targetGeneration === undefined) {
    if (target === undefined) {
      return admissionTargetOf(state);
    }
    return { target, targetGeneration };
  }
  const resolved = state.session.targetForGeneration?.(state.seat, targetGeneration);
  if (resolved === undefined || resolved.kind === "waiting") {
    return "waiting";
  }
  if (resolved.kind === "gone") {
    return "gone";
  }
  if (target === undefined || resolved.generation !== targetGeneration) {
    return { target: resolved.target, targetGeneration: resolved.generation };
  }
  return { target, targetGeneration };
}

/** Offers one message to the program it goes to, in its turn at the launcher: no line goes between the two. */
async function offerInTurn(state: PipeState, message: PipeMessage): Promise<boolean> {
  if (state.isEnded || state.isCurrent?.() === false) {
    // The seat ended while an earlier line went in, and the message was answered then.
    return true;
  }
  const to = recipientOf(state, message);
  if (to === "waiting") {
    return false;
  }
  if (to === "gone") {
    const reason = "the original pipe program was replaced";
    return settleSend(state, message, { kind: "notTaken", reason });
  }
  const { target } = to;
  let { mark } = state;
  if (mark === undefined || target !== undefined) {
    mark = state.session.mark(state.seat);
  }
  state.mark ??= mark;
  if (!markHanded(state, message, { mark, to })) {
    return false;
  }
  const line = {
    text: message.text,
    uuid: message.uuid,
    isNow: message.isNow,
    isProgram: message.isProgram,
    ...(target !== undefined && { target }),
  };
  let written: PipeWrite;
  try {
    written = await state.session.send(state.seat, line);
  } catch (error) {
    state.logger.error("pipe inbox send raised an error", {
      seat: state.seat,
      id: message.id,
      error,
    });
    written = { kind: "notTaken", reason: errorReason(error) };
  }
  if (state.isEnded || state.isCurrent?.() === false || message.phase !== "sending") {
    // The seat ended while the line went in, and the message was answered then.
    return true;
  }
  return settleSend(state, message, written);
}

async function sendOne(state: PipeState, message: PipeMessage): Promise<boolean> {
  const isSettled = await serially(state, () => offerInTurn(state, message));
  if (message.isNow && message.phase === "inSession") {
    await detachRunning(state, message.target);
  }
  return isSettled;
}

export { holdWaiting, newMessageTargetOf, sendOne, serially, unwritten, waitingOrder, writeWhileCurrent };
