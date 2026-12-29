import { INBOX_ACTION_REFUSAL, type InboxActionAnswer, type InboxMessageAnswer } from "@seatd/protocol/inbox";
import { statusFromStore, storedNow, unheldReason } from "./turn-queue-admission.service.ts";
import { deliver, emit, hold, replay } from "./turn-queue-answers.service.ts";
import { waitingOrder } from "./turn-queue-entry.service.ts";
import { isQueueActive } from "./turn-queue-marks.service.ts";
import type {
  AnsweredMessage,
  AnsweringState,
  InboxFollower,
  QueuedMessage,
  QueueState,
} from "./turn-queue-state.service.ts";
import { keep, STORE_FAILED } from "./turn-queue-store.service.ts";

/** Where a settled message stands for an action that came too late: entered, or ended. */
function tooLate(message: AnsweredMessage): (typeof INBOX_ACTION_REFUSAL)["alreadyFinal" | "alreadyEntered"] {
  if (message.status === "final") {
    return INBOX_ACTION_REFUSAL.alreadyFinal;
  }
  return INBOX_ACTION_REFUSAL.alreadyEntered;
}

/**
 * Waits for the pass in flight, if any, so an action is decided on what it came to: a message being typed or handed
 * over is neither waiting nor entered until the pass ends, within seconds.
 */
async function afterPass(state: { readonly busy: Promise<void> | undefined }): Promise<void> {
  const { busy } = state;
  if (busy === undefined) {
    return;
  }
  await busy;
  await afterPass(state);
}

function cancelRefusal(id: string, reason: string): InboxActionAnswer {
  return { cancel: id, receipt: "refused", reason };
}

/** Takes a message back before it was entered. What seatd typed of it and left in the box is erased. */
async function cancelWaiting(state: QueueState, message: QueuedMessage): Promise<void> {
  message.status = "final";
  message.hold = undefined;
  let detail: string | undefined;
  let left: Extract<InboxMessageAnswer, { readonly receipt: "cancelled" }>["left"] = "none";
  const { typedPieces } = message;
  if (typedPieces > 0) {
    message.typedPieces = 0;
    const erased = await state.entry.erase(state.seat, message.text, { typedPieces });
    if (!isQueueActive(state)) {
      return;
    }
    if (erased.kind === "notErased") {
      detail = `part of its words is still in the box: ${erased.detail}`;
      left = "box";
    }
  }
  emit(state, message, { id: message.id, receipt: "cancelled", left, detail });
}

/**
 * Ends a message the program moved back into the box. seatd cannot see the whole box, so it cannot know the words
 * are only its own: they stay, and the answer says so.
 */
function cancelReturned(state: QueueState, message: QueuedMessage): void {
  message.status = "final";
  emit(state, message, {
    id: message.id,
    receipt: "cancelled",
    left: "box",
    detail: "its words are still in the box, unsent",
  });
}

/** `cancel`: a waiting or held message ends cancelled for everyone following it; a returned one too, its words left. */
async function cancel(state: QueueState, id: string): Promise<InboxActionAnswer> {
  await afterPass(state);
  if (!isQueueActive(state)) {
    return cancelRefusal(id, "seat-gone");
  }
  const message = state.byId.get(id);
  if (message === undefined) {
    return cancelRefusal(id, unheldReason(state, id));
  }
  if (message.status === "waiting") {
    await cancelWaiting(state, message);
    return { cancel: id, receipt: "done" };
  }
  if (message.status === "returned") {
    cancelReturned(state, message);
    return { cancel: id, receipt: "done" };
  }
  if (message.status === "afterEnter") {
    return cancelRefusal(id, INBOX_ACTION_REFUSAL.alreadyEntered);
  }
  return cancelRefusal(id, tooLate(message));
}

/**
 * `now`: promote even a held message. Priority never entitles it to replace text already in the box
 * or to interrupt a different turn when a hold clears.
 */
async function sendNow(state: QueueState, id: string): Promise<InboxActionAnswer> {
  await afterPass(state);
  if (!isQueueActive(state)) {
    return { now: id, receipt: "refused", reason: "seat-gone" };
  }
  const message = state.byId.get(id);
  if (message === undefined) {
    return storedNow(state, id);
  }
  if (message.status === "entered") {
    return { now: id, receipt: "done" };
  }
  if (message.status !== "waiting") {
    return { now: id, receipt: "refused", reason: tooLate(message) };
  }
  if (message.nowOrder > 0 && message.nowOrder === state.nowCount) {
    return { now: id, receipt: "done" };
  }
  // A promotion behind a partial entry must not interrupt that entry's eventual turn.
  const partial = state.messages.find((other) => other.status === "waiting" && other.typedPieces > 0);
  if (
    partial &&
    !message.hold &&
    !hold(state, message, { reason: partial.hold?.reason ?? "question-open" })
  ) {
    return { now: id, receipt: "refused", reason: STORE_FAILED };
  }
  const previous = message.nowOrder;
  // Its place ahead is stored before the answer says it has one; a store that refuses it leaves it where it was.
  message.nowOrder = state.nowCount + 1;
  try {
    keep(state, message);
  } catch (error) {
    message.nowOrder = previous;
    state.logger.error("the turn inbox could not store a send-now", { seat: state.seat, id, error });
    return { now: id, receipt: "refused", reason: STORE_FAILED };
  }
  state.nowCount = message.nowOrder;
  return { now: id, receipt: "queued" };
}

/** `stop`: one interrupt of the running turn, which seatd sends only while the screen shows it working. */
async function stop(state: QueueState): Promise<InboxActionAnswer> {
  const sent = await state.entry.interrupt(state.seat);
  if (sent.kind === "sent") {
    return { stop: true, receipt: "done" };
  }
  return { stop: true, receipt: "refused", reason: sent.reason };
}

/**
 * What `pending` replays of a message: its first answer, its `entering` marker when it has one (a caller that
 * lost its connection relies on it to know the message may have gone), and its latest answer.
 */
function listed(message: AnsweredMessage): AnsweredMessage["answers"] {
  const [first] = message.answers;
  const entering = message.answers.find((answer) => answer.receipt === "entering");
  const last = message.answers.at(-1);
  const kept: AnsweredMessage["answers"] = [];
  for (const answer of [first, entering, last]) {
    if (answer !== undefined && !kept.includes(answer)) {
      kept.push(answer);
    }
  }
  return kept;
}

/** Whether a message still counts as pending: not final, and for an entered one, its return watch still open. */
function isPending(message: AnsweredMessage): boolean {
  if (message.status === "entered") {
    return message.isWatched;
  }
  return message.status !== "final";
}

/** `pending`: every message not yet final on the seat, each with its first, entering and latest answer, then the seat's. */
function pending(
  state: AnsweringState & { readonly messages: readonly AnsweredMessage[] },
  follower: InboxFollower,
): void {
  const open = state.messages.filter(isPending);
  for (const message of open) {
    for (const answer of listed(message)) {
      deliver(state, follower, answer);
    }
  }
  deliver(state, follower, { pending: true, receipt: "done", count: open.length });
  state.seatFollowers.add(follower);
}

/**
 * `status`: replays what a message has been answered and follows it on, from any connection. An id the queue does
 * not hold is answered from the store, so a message that ended under an earlier process of the seat still replays.
 */
function status(
  state: AnsweringState & { readonly byId: ReadonlyMap<string, AnsweredMessage> },
  id: string,
  follower: InboxFollower,
): void {
  const message = state.byId.get(id);
  if (message === undefined) {
    statusFromStore(state, id, follower);
    return;
  }
  replay(state, message, follower);
}

/** How many messages are ahead of a new one in seatd's queue: those waiting or being typed. */
function aheadOf(state: QueueState): number {
  return (
    waitingOrder(state).length + state.messages.filter((message) => message.status === "entering").length
  );
}

export { afterPass, aheadOf, cancel, pending, sendNow, status, stop, tooLate };
