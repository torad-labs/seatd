import type { TurnEntryAnswer } from "./turn-entry.port.ts";
import { emit, emitStored, endOpenMessage, hold, refuse } from "./turn-queue-answers.service.ts";
import type { QueuedMessage, QueueState } from "./turn-queue-state.service.ts";
import { keep, keepOrLog, STORE_FAILED } from "./turn-queue-store.service.ts";
import { squeezed } from "./turn-queue-text.policy.ts";

/** The hold a draft in the box is when the box holds a message that came back, not his own words. */
const RETURNED_IN_BOX = "returned-in-box";
const DRAFT_IN_BOX = "draft-in-box";
const QUESTION_OPEN = "question-open";

/** The messages waiting to go, in the order they go: those he sent ahead (the latest ask first), then the rest as they came. */
function waitingOrder(state: QueueState): QueuedMessage[] {
  const waiting = state.messages.filter((message) => message.status === "waiting");
  const ahead = waiting.filter((message) => message.nowOrder > 0).sort((a, b) => b.nowOrder - a.nowOrder);
  return [...ahead, ...waiting.filter((message) => message.nowOrder === 0)];
}

/** Whether the box holds the words of a message that came back: then what waits is not a draft of his. */
function holdsReturned(state: QueueState, box: string | undefined): boolean {
  if (box === undefined) {
    return false;
  }
  const shown = squeezed(box);
  return state.messages.some((message) => message.status === "returned" && shown.includes(message.squeezed));
}

function holdReasonOf(state: QueueState, answer: Extract<TurnEntryAnswer, { kind: "held" }>): string {
  if (answer.reason === DRAFT_IN_BOX && holdsReturned(state, answer.box)) {
    return RETURNED_IN_BOX;
  }
  return answer.reason;
}

/** Holds the head and everything waiting behind it for the head's reason. */
function holdAll(
  state: QueueState,
  answer: { readonly reason: string; readonly detail?: string | undefined },
): void {
  for (const message of waitingOrder(state)) {
    hold(state, message, answer);
  }
}

/** Whether the entry began typing: its `entering` answer was written, so it may have gone. */
function hasStartedTyping(message: QueuedMessage): boolean {
  return message.answers.some((answer) => answer.receipt === "entering");
}

function endUnfinished(state: QueueState, reason: string): void {
  for (const message of state.messages) {
    endOpenMessage(state, message, reason);
  }
}

/**
 * Stops the running turn for a message he sent ahead, once, when nothing holds it: the box is empty (a draft
 * would hold the message, and an Escape would have been for nothing) and the seat is working on its screen. A
 * refusal, such as a question open, is left to the entry, which holds the message under its own reason.
 */
async function interruptFor(state: QueueState, message: QueuedMessage): Promise<void> {
  const seen = await state.entry.look(state.seat);
  if (!isActive(state) || seen.kind !== "seen" || seen.box.kind !== "empty" || seen.activity !== "working") {
    return;
  }
  const sent = await state.entry.interrupt(state.seat);
  if (isActive(state) && sent.kind === "sent") {
    message.isInterrupted = true;
    keepOrLog(state, message);
  }
}

/** What the head's entry came to: the next message may go, or the queue stops here until its next look. */
type HeadOutcome = "next" | "stop";

/** The answer of an entry that ended: entered, held, held after Enter, refused or the seat gone. */
function settleHead(state: QueueState, head: QueuedMessage, answer: TurnEntryAnswer): HeadOutcome {
  if (answer.kind === "seatGone") {
    endUnfinished(state, "seat-gone");
    return "stop";
  }
  // The attempt is over. A future attempt writes a new mark.
  head.typingAt = undefined;
  head.enterAt = undefined;
  if (answer.kind === "entered") {
    head.status = "entered";
    head.hold = undefined;
    head.typedPieces = 0;
    head.isWatched = true;
    head.watchFrom = state.clock.now();
    emit(state, head, { id: head.id, receipt: "entered", seatWasIdle: answer.isSeatIdle });
    return "next";
  }
  head.status = "waiting";
  if (answer.kind === "held") {
    head.typedPieces = answer.typedPieces ?? 0;
    // Back to waiting with the pieces it left in the box, stored even when its hold is the one it already had.
    keepOrLog(state, head);
    holdAll(state, { reason: holdReasonOf(state, answer), detail: answer.detail });
    return "stop";
  }
  if (answer.kind === "heldAfterEnter") {
    head.status = "afterEnter";
    head.typedPieces = 0;
    hold(state, head, { reason: answer.reason });
    holdAll(state, { reason: QUESTION_OPEN });
    return "stop";
  }
  if (answer.kind === "uncertain") {
    head.status = "final";
    emit(state, head, { id: head.id, receipt: "uncertain", reason: answer.reason, detail: answer.detail });
    return "next";
  }
  refuse(state, head, { reason: answer.reason, detail: answer.detail });
  return "next";
}

/** What an entry that raised an error came to: not known to have gone if it had begun typing, else not sent. */
function raisedAnswer(head: QueuedMessage): TurnEntryAnswer {
  if (hasStartedTyping(head)) {
    return {
      kind: "uncertain",
      reason: "entry-error",
      detail: "the entry raised an error after typing began",
    };
  }
  return {
    kind: "refused",
    reason: "entry-failed",
    detail: "the entry raised an error before anything was typed",
  };
}

/**
 * The `typing` mark (35-durable-turn-inbox.md section 4), stored before the first key of each attempt: an attempt
 * is in flight, and how many have begun. The first time it is stored with the `entering` answer, which is sent once
 * it is: a caller that sees it and then no final answer knows the message may have been submitted. A store that
 * refuses it leaves the message as it was, and the throw stops the key.
 */
function markTyping(state: QueueState, head: QueuedMessage): void {
  requireActive(state);
  const before = { attempts: head.attempts, typingAt: head.typingAt, enterAt: head.enterAt };
  head.attempts += 1;
  head.typingAt = state.clock.now();
  head.enterAt = undefined;
  try {
    if (hasStartedTyping(head)) {
      keep(state, head);
    } else {
      emitStored(state, head, { id: head.id, receipt: "entering" });
    }
  } catch (error) {
    Object.assign(head, before);
    throw error;
  }
}

/** The `enter` mark, stored before the one Enter. A store that refuses it leaves no mark, and the throw stops Enter. */
function markEnter(state: QueueState, head: QueuedMessage): void {
  requireActive(state);
  head.enterAt = state.clock.now();
  try {
    keep(state, head);
  } catch (error) {
    head.enterAt = undefined;
    throw error;
  }
}

/** Which mark the store refused during an entry, if one did. */
interface EntryMarks {
  unstored: "typing" | "enter" | undefined;
}

/**
 * An entry a mark stopped: nothing more went to the seat for it. Before a `typing` mark, nothing of this attempt
 * was typed. Before an `enter` mark the whole text is in the box, unsent, and seatd's own words are erased. Either
 * way the message waits where the store has it, and the next look tries again.
 */
async function unmarkedAnswer(
  state: QueueState,
  head: QueuedMessage,
  failed: { readonly mark: "typing" | "enter"; readonly error: unknown },
): Promise<TurnEntryAnswer> {
  state.logger.error("the turn inbox could not store an entry's mark, so no key went for it", {
    seat: state.seat,
    id: head.id,
    mark: failed.mark,
    error: failed.error,
  });
  if (failed.mark === "typing") {
    return { kind: "held", reason: STORE_FAILED, typedPieces: head.typedPieces };
  }
  const erased = await state.entry.erase(state.seat, head.text);
  if (erased.kind === "erased") {
    return { kind: "held", reason: STORE_FAILED, detail: "its words were erased from the box, unsent" };
  }
  return { kind: "held", reason: STORE_FAILED, detail: "its words are still in the box, unsent" };
}

async function enterHead(state: QueueState, head: QueuedMessage): Promise<TurnEntryAnswer> {
  const marks: EntryMarks = { unstored: undefined };
  const marked = (mark: "typing" | "enter", write: () => void): void => {
    try {
      write();
    } catch (error) {
      marks.unstored = mark;
      throw error;
    }
  };
  try {
    return await state.entry.enter(state.seat, {
      text: head.text,
      resumeAt: head.typedPieces,
      signal: state.lifetime.signal,
      isCurrent: (): boolean => isActive(state),
      onTyping: (): void => marked("typing", () => markTyping(state, head)),
      onEnter: (): void => marked("enter", () => markEnter(state, head)),
    });
  } catch (error) {
    if (!isActive(state)) {
      return { kind: "seatGone" };
    }
    if (marks.unstored !== undefined) {
      return await unmarkedAnswer(state, head, { mark: marks.unstored, error });
    }
    state.logger.error("the turn queue's entry raised an error", { seat: state.seat, id: head.id, error });
    return raisedAnswer(head);
  }
}

async function takeHead(state: QueueState, head: QueuedMessage): Promise<HeadOutcome> {
  if (head.nowOrder > 0 && !head.isInterrupted) {
    await interruptFor(state, head);
  }
  if (!isActive(state)) {
    return "stop";
  }
  const answer = await enterHead(state, head);
  if (!isActive(state) || head.status !== "entering") {
    // The seat ended while the message went in: it was refused then, and nothing more is said.
    return "stop";
  }
  return settleHead(state, head, answer);
}

/**
 * One pass over the queue: the head enters, and the next one tries at once, until a message is held or none waits.
 * Nothing is entered while the daemon is not ready, or while a message's Enter is still being judged: the box
 * holds what that Enter left, and nothing may be typed beside it.
 */
async function drivePass(state: QueueState): Promise<void> {
  if (!(isActive(state) && state.isReady())) {
    return;
  }
  if (state.messages.some((message) => message.status === "afterEnter")) {
    holdAll(state, { reason: QUESTION_OPEN });
    return;
  }
  const [head] = waitingOrder(state);
  if (head === undefined) {
    return;
  }
  head.status = "entering";
  if ((await takeHead(state, head)) === "next") {
    await drivePass(state);
  }
}

function isActive(state: QueueState): boolean {
  return !state.isEnded && state.isCurrent?.() !== false;
}

function requireActive(state: QueueState): void {
  if (!isActive(state)) {
    throw new Error("the queue no longer drives this seat");
  }
}

export { drivePass, endUnfinished, isActive, waitingOrder };
