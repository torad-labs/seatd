import type { TurnEntryAnswer } from "./turn-entry.port.ts";
import { emit, endOpenMessage, hold, refuse } from "./turn-queue-answers.service.ts";
import { enterHead, hasStartedTyping, isQueueActive, raisedAnswer } from "./turn-queue-marks.service.ts";
import type { QueuedMessage, QueueState } from "./turn-queue-state.service.ts";
import { keepOrLog } from "./turn-queue-store.service.ts";
import { squeezed } from "./turn-queue-text.policy.ts";

/** The hold a draft in the box is when the box holds a message that came back, not his own words. */
const RETURNED_IN_BOX = "returned-in-box";
const DRAFT_IN_BOX = "draft-in-box";
const QUESTION_OPEN = "question-open";

/** The messages waiting to go, in the order they go: those he sent ahead (the latest ask first), then the rest as they came. */
function waitingOrder(state: QueueState): QueuedMessage[] {
  const waiting = state.messages.filter((message) => message.status === "waiting");
  // A partially entered message owns the box until its pieces have been submitted or taken back.
  const partial = waiting.filter((message) => message.typedPieces > 0);
  const untouched = waiting.filter((message) => message.typedPieces === 0);
  const ahead = untouched.filter((message) => message.nowOrder > 0).sort((a, b) => b.nowOrder - a.nowOrder);
  return [...partial, ...ahead, ...untouched.filter((message) => message.nowOrder === 0)];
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

function endUnfinished(state: QueueState, reason: string): void {
  for (const message of state.messages) {
    endOpenMessage(state, message, reason);
  }
}

/** Stops the running turn for a send-now message when the box is empty and the seat is working. */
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

/**
 * An entry that was refused. A refusal after Enter says the box kept the text, and a slow program may take the turn
 * right after. So a store that refuses this row never sends the message back to waiting, where the next look would
 * type and enter it again.
 */
function settleRefused(
  state: QueueState,
  head: QueuedMessage,
  refusal: {
    readonly reason: string;
    readonly detail?: string | undefined;
    readonly hasPressedEnter: boolean;
  },
): HeadOutcome {
  head.status = "waiting";
  if (refusal.hasPressedEnter) {
    head.status = "final";
  }
  if (!refuse(state, head, { reason: refusal.reason, detail: refusal.detail })) {
    return "stop";
  }
  return "next";
}

function parkHead(
  state: QueueState,
  head: QueuedMessage,
  {
    answer,
    hasMark,
  }: {
    readonly answer: Extract<TurnEntryAnswer, { kind: "held" }>;
    readonly hasMark: boolean;
  },
): void {
  head.status = "waiting";
  const pieces = answer.typedPieces ?? 0;
  // A redraw of the same draft changes no durable fact. A cleared typing mark still must be saved.
  if (hasMark || pieces !== head.typedPieces) {
    head.typedPieces = pieces;
    keepOrLog(state, head);
  }
  holdAll(state, { reason: holdReasonOf(state, answer), detail: answer.detail });
}

/** The answer of an entry that ended: entered, held, held after Enter, refused or the seat gone. */
function settleHead(state: QueueState, head: QueuedMessage, answer: TurnEntryAnswer): HeadOutcome {
  if (answer.kind === "seatGone") {
    endUnfinished(state, "seat-gone");
    return "stop";
  }
  // Enter went to the program on this attempt when its mark was stored, whatever the entry then answered.
  const hasMark = head.typingAt !== undefined || head.enterAt !== undefined;
  const hasPressedEnter = head.enterAt !== undefined;
  // The attempt is over. A future attempt writes a new mark.
  head.typingAt = undefined;
  head.enterAt = undefined;
  if (answer.kind === "entered") {
    head.status = "entered";
    head.hold = undefined;
    head.typedPieces = 0;
    head.isWatched = true;
    head.watchFrom = state.clock.now();
    if (!emit(state, head, { id: head.id, receipt: "entered", seatWasIdle: answer.isSeatIdle })) {
      return "stop";
    }
    return "next";
  }
  if (answer.kind === "held") {
    parkHead(state, head, { answer, hasMark });
    return "stop";
  }
  if (answer.kind === "heldAfterEnter") {
    head.status = "afterEnter";
    head.typedPieces = 0;
    if (!hold(state, head, { reason: answer.reason })) {
      return "stop";
    }
    holdAll(state, { reason: QUESTION_OPEN });
    return "stop";
  }
  if (answer.kind === "uncertain") {
    // Once typing or Enter started, never revert head.status to "waiting" on store failure:
    // re-selecting it would re-submit an already-sent turn and violate at-most-once delivery.
    head.status = "final";
    const uncertain = {
      id: head.id,
      receipt: "uncertain" as const,
      reason: answer.reason,
      detail: answer.detail,
    };
    if (!emit(state, head, uncertain)) {
      return "stop";
    }
    return "next";
  }
  return settleRefused(state, head, { reason: answer.reason, detail: answer.detail, hasPressedEnter });
}

function recoverEntering(state: QueueState, head: QueuedMessage, error: unknown): void {
  state.logger.error("the turn queue's head pass raised an error", { seat: state.seat, id: head.id, error });
  if (head.status !== "entering") {
    return;
  }
  if (hasStartedTyping(head)) {
    settleHead(state, head, raisedAnswer(head));
  } else {
    head.status = "waiting";
  }
}

async function takeHead(state: QueueState, head: QueuedMessage): Promise<HeadOutcome> {
  if (head.nowOrder > 0 && !head.isInterrupted && head.hold === undefined) {
    try {
      await interruptFor(state, head);
    } catch (error) {
      state.logger.error("the turn queue could not interrupt for a send-now", {
        seat: state.seat,
        id: head.id,
        error,
      });
      if (head.status === "entering") {
        head.status = "waiting";
      }
      return "stop";
    }
  }
  if (!isActive(state)) {
    if (head.status === "entering") {
      head.status = "waiting";
    }
    return "stop";
  }
  const answer = await enterHead(state, head);
  if (!isActive(state) || head.status !== "entering") {
    return "stop";
  }
  return settleHead(state, head, answer);
}

/** One pass over the queue: the head enters, then the next tries at once until held or none waits. */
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
  let outcome: HeadOutcome;
  try {
    outcome = await takeHead(state, head);
  } catch (error) {
    recoverEntering(state, head, error);
    return;
  }
  if (outcome === "next") {
    await drivePass(state);
  }
}

function isActive(state: QueueState): boolean {
  return isQueueActive(state);
}

export { drivePass, endUnfinished, isActive, waitingOrder };
