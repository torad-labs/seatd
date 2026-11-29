import type { InboxAnswer, InboxMessageAnswer } from "@seatd/protocol/inbox";
import { isoTimeOf } from "#kernel/iso-time.ts";
import { endedRunAnswer } from "./turn-inbox-endings.service.ts";
import type { AnsweredMessage, AnsweringState, InboxFollower } from "./turn-queue-state.service.ts";
import { isSettled, keep } from "./turn-queue-store.service.ts";

/** Writes to a connection without letting its failure reach the queue: a dead connection loses nothing here. */
function deliver(state: AnsweringState, follower: InboxFollower, answer: InboxAnswer): void {
  try {
    follower.write(answer);
  } catch (error) {
    state.logger.warn("inbox connection refused an answer", { seat: state.seat, error });
  }
}

function listeners(state: AnsweringState, message: AnsweredMessage): Set<InboxFollower> {
  return new Set([...message.followers, ...state.seatFollowers]);
}

/** Tells everyone listening an answer already kept, and lets them go once nothing more will be said of the message. */
function tell(state: AnsweringState, message: AnsweredMessage, answer: InboxMessageAnswer): void {
  for (const follower of listeners(state, message)) {
    deliver(state, follower, answer);
  }
  if (isSettled(message)) {
    message.followers.clear();
  }
}

/**
 * Keeps the answer for `status`, a hold replacing the one before it, stores the message's row with it, and only then
 * tells everyone listening. Throws when the store does, with the answer neither kept nor told: a caller that read an
 * answer reads it again from the store after any restart (35-durable-turn-inbox.md section 2).
 */
function emitStored(state: AnsweringState, message: AnsweredMessage, answer: InboxMessageAnswer): void {
  const before = message.answers;
  let kept = before;
  if (answer.receipt === "held") {
    kept = before.filter((earlier) => earlier.receipt !== "held");
  }
  message.answers = [...kept, answer];
  try {
    keep(state, message);
  } catch (error) {
    message.answers = before;
    throw error;
  }
  tell(state, message, answer);
}

/** As `emitStored`, for an answer that records what already happened: one the store refuses is logged, and not sent. */
function emit(state: AnsweringState, message: AnsweredMessage, answer: InboxMessageAnswer): void {
  try {
    emitStored(state, message, answer);
  } catch (error) {
    state.logger.error("the turn inbox could not store an answer, so it is not sent", {
      seat: state.seat,
      id: message.id,
      receipt: answer.receipt,
      error,
    });
  }
}

/** Replays what a message has been answered so far to one connection, then follows it on while it can still change. */
function replay(state: AnsweringState, message: AnsweredMessage, follower: InboxFollower): void {
  for (const answer of message.answers) {
    deliver(state, follower, answer);
  }
  if (!isSettled(message)) {
    message.followers.add(follower);
  }
}

/**
 * Holds a waiting message for `reason`. The first time, and each time the reason changes, `since` is now and the
 * answer is written at once. While the reason stands nothing more is written: `status` and `pending` replay the
 * hold with its `since`, and a dead daemon closes the socket, so a repeat would prevent nothing.
 */
function hold(
  state: AnsweringState,
  message: AnsweredMessage,
  why: { readonly reason: string; readonly detail?: string | undefined },
): void {
  const { reason, detail } = why;
  if (message.hold?.reason === reason) {
    return;
  }
  message.hold = { reason, since: isoTimeOf(state.clock.now()) };
  emit(state, message, {
    id: message.id,
    receipt: "held",
    reason,
    since: message.hold.since,
    detail,
  });
}

/** Ends a message that is not final yet with a refusal. */
function refuse(
  state: AnsweringState,
  message: AnsweredMessage,
  why: { readonly reason: string; readonly detail?: string | undefined },
): void {
  message.status = "final";
  message.isWatched = false;
  emit(state, message, { id: message.id, receipt: "refused", reason: why.reason, detail: why.detail });
}

/** Ends a live item with the same receipt as recovery of its row. */
function endOpenMessage(state: AnsweringState, message: AnsweredMessage, reason: string): void {
  if (message.finalAt !== undefined || message.status === "final") {
    return;
  }
  const answer = endedRunAnswer({ id: message.id, stage: message.status, seam: message.seam() }, reason);
  message.status = "final";
  message.isWatched = false;
  emit(state, message, answer);
}

export { deliver, emit, emitStored, endOpenMessage, hold, refuse, replay, tell };
