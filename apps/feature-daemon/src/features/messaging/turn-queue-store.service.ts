import type { StoredTurnMessage, WallMs } from "./turn-inbox.types.ts";
import { storedAnswerOf } from "./turn-inbox-answers.service.ts";
import type { AnsweredMessage, AnsweringState } from "./turn-queue-state.service.ts";

/*
 * The turn queues' writes to the turn inbox's store (35-durable-turn-inbox.md section 3.2). Each is one synchronous
 * statement, written in the same turn of the event loop as the change it records and before anything is sent or
 * reaches the seat for it. A write that throws stops the step it stands before.
 */

/** The reason a message, or an action, is refused when the store could not keep what it would record. */
const STORE_FAILED = "store-failed";

/** A message that nobody needs to hear about any more: ended, or entered and out of the program's queue. */
function isSettled(message: AnsweredMessage): boolean {
  if (message.status === "final") {
    return true;
  }
  return message.status === "entered" && !message.isWatched;
}

/** When the message was over: the moment it first is, kept from then on, since a row that is over never opens again. */
function finalAtOf(state: AnsweringState, message: AnsweredMessage): WallMs | undefined {
  if (message.finalAt !== undefined || !isSettled(message)) {
    return message.finalAt;
  }
  return state.clock.now();
}

/** The message's row as it is now. A row that is over is stored with no words, whatever it is handed. */
function rowOf(state: AnsweringState, message: AnsweredMessage): StoredTurnMessage {
  const now = state.clock.now();
  return {
    messageId: message.stored.messageId,
    seat: state.seat,
    id: message.id,
    origin: "socket",
    sender: message.from,
    ...(message.stored.senderPeer !== undefined && { senderPeer: message.stored.senderPeer }),
    text: message.text,
    sent: { text: message.text, attachments: [] },
    textHash: message.stored.textHash,
    run: state.run,
    stage: message.status,
    answers: message.answers.map(storedAnswerOf),
    seam: message.seam(),
    admittedAt: message.stored.admittedAt,
    updatedAt: now,
    finalAt: finalAtOf(state, message),
  };
}

/** Stores a message that came in, its answers so far with it. Throws when the store does, and nothing is kept. */
function insertRow(state: AnsweringState, message: AnsweredMessage): void {
  state.inbox.insert(rowOf(state, message));
}

/**
 * Writes the message's row as it is now: its stage, answers and seam, and when it is over, the moment and no words.
 * Throws when the store does; the caller then does not act on what it could not keep.
 */
function keep(state: AnsweringState, message: AnsweredMessage): void {
  const row = rowOf(state, message);
  state.inbox.update(row);
  message.finalAt = row.finalAt;
}

/**
 * Writes the message's row after something already happened that nothing waited on, such as a hold's pieces or the
 * box seen clear. A write that fails is logged: the queue goes on, and the store keeps the row as it last was.
 */
function keepOrLog(state: AnsweringState, message: AnsweredMessage): void {
  try {
    keep(state, message);
  } catch (error) {
    state.logger.error("the turn inbox could not store a message's row", {
      seat: state.seat,
      id: message.id,
      error,
    });
  }
}

export { insertRow, isSettled, keep, keepOrLog, STORE_FAILED };
