import {
  INBOX_ACTION_REFUSAL,
  INBOX_REFUSAL,
  type InboxActionAnswer,
  type InboxAnswer,
  type InboxMessageAnswer,
  type InboxRequest,
} from "@seatd/protocol/inbox";
import type { StoredTurnMessage, TurnInboxStage } from "./turn-inbox.types.ts";
import { answerOf } from "./turn-inbox-answers.service.ts";
import { deliver, replay, tell } from "./turn-queue-answers.service.ts";
import type {
  AnsweredMessage,
  AnsweringState,
  InboxFollower,
  StoredIdentity,
} from "./turn-queue-state.service.ts";
import { insertRow, STORE_FAILED } from "./turn-queue-store.service.ts";

/*
 * How both turn queues take a message line in, and answer for an id they do not hold in memory, from the turn inbox's
 * store: within its seven days an id is idempotent across daemons and across
 * processes of the seat.
 */

/** The stages at which Enter was pressed or the program took the message: an action on it comes too late. */
const ENTERED_STAGES: ReadonlySet<TurnInboxStage> = new Set(["afterEnter", "entered", "returned"]);

type MessageLine = Extract<InboxRequest, { readonly kind: "message" }>;

/** What the store holds under an id, or that it could not be read. */
type StoredLookup =
  | { readonly kind: "found"; readonly message: StoredTurnMessage }
  | { readonly kind: "none" }
  | { readonly kind: "failed" };

/** A queue's state as admission works on it: its store and the messages it holds. */
interface AdmittingState<Message extends AnsweredMessage> extends AnsweringState {
  readonly messages: Message[];
  readonly byId: Map<string, Message>;
}

/** How a queue builds a new message, and how many are ahead of it. */
interface Admission<Message extends AnsweredMessage> {
  readonly ahead: number;
  create(stored: StoredIdentity): Message;
}

/**
 * SHA-256 of his words and his files' paths as admitted, which stays after the
 * words go, so the same id with other words is still refused `id-conflict`. No message carries files yet.
 */
function textHashOf(state: AnsweringState, text: string): string {
  return state.sha256(JSON.stringify({ text, paths: [] }));
}

function lookUp(state: AnsweringState, id: string): StoredLookup {
  try {
    const message = state.inbox.find(state.seat, id);
    if (message === undefined) {
      return { kind: "none" };
    }
    return { kind: "found", message };
  } catch (error) {
    state.logger.error("the turn inbox could not read a message's row", { seat: state.seat, id, error });
    return { kind: "failed" };
  }
}

function storeFailed(id: string, detail: string): InboxAnswer {
  return { id, receipt: "refused", reason: STORE_FAILED, detail };
}

function idConflict(id: string): InboxAnswer {
  return { id, receipt: "refused", reason: "id-conflict", detail: "that id was used for another text" };
}

/**
 * Replays what the store kept of a message this queue does not hold. It is not followed: nothing in this queue moves
 * it. A row this daemon cannot read back as answers is refused rather than replayed in part.
 */
function replayStored(state: AnsweringState, message: StoredTurnMessage, follower: InboxFollower): void {
  let answers: InboxMessageAnswer[];
  try {
    answers = message.answers.map(answerOf);
  } catch (error) {
    state.logger.error("the turn inbox holds a row it cannot replay", {
      seat: state.seat,
      id: message.id,
      error,
    });
    deliver(state, follower, storeFailed(message.id, "the stored answers could not be read"));
    return;
  }
  for (const answer of answers) {
    deliver(state, follower, answer);
  }
}

/** Answers a known id from storage without admitting it. A failed read never looks like an unknown id. */
function replayFromStore(
  state: AnsweringState,
  query: { readonly id: string; readonly follower: InboxFollower; readonly text?: string },
): boolean {
  const { id, follower, text } = query;
  const found = lookUp(state, id);
  if (found.kind === "none") {
    return false;
  }
  if (found.kind === "failed") {
    let detail = "the store could not be read";
    if (text !== undefined) {
      detail += ", and nothing of it was typed";
    }
    deliver(state, follower, storeFailed(id, detail));
  } else if (text !== undefined && found.message.textHash !== textHashOf(state, text)) {
    deliver(state, follower, idConflict(id));
  } else {
    replayStored(state, found.message, follower);
  }
  return true;
}

function statusFromStore(state: AnsweringState, id: string, follower: InboxFollower): void {
  if (!replayFromStore(state, { id, follower })) {
    deliver(state, follower, { id, receipt: "refused", reason: INBOX_REFUSAL.unknownId, durable: true });
  }
}

/** Only a recorded entry satisfies a repeat press; returned text is not a completed send. */
function storedNow(state: AnsweringState, id: string): InboxActionAnswer {
  const found = lookUp(state, id);
  if (found.kind === "found" && found.message.stage === "entered") {
    return { now: id, receipt: "done" };
  }
  return { now: id, receipt: "refused", reason: reasonOfLookup(found) };
}

function unheldReason(state: AnsweringState, id: string): ReturnType<typeof reasonOfLookup> {
  return reasonOfLookup(lookUp(state, id));
}

function reasonOfLookup(
  found: StoredLookup,
): (typeof INBOX_ACTION_REFUSAL)["unknownId" | "alreadyEntered" | "alreadyFinal"] | typeof STORE_FAILED {
  if (found.kind === "none") {
    return INBOX_ACTION_REFUSAL.unknownId;
  }
  if (found.kind === "failed") {
    return STORE_FAILED;
  }
  if (ENTERED_STAGES.has(found.message.stage)) {
    return INBOX_ACTION_REFUSAL.alreadyEntered;
  }
  return INBOX_ACTION_REFUSAL.alreadyFinal;
}

/**
 * A new message: stored with its `accepted` answer before that answer is sent. One the store refuses is refused to
 * its connection `store-failed` and kept nowhere, so nothing of it is ever typed.
 */
function admitNew<Message extends AnsweredMessage>(
  state: AdmittingState<Message>,
  line: { readonly request: MessageLine; readonly follower: InboxFollower },
  admission: Admission<Message>,
): Message | undefined {
  const { request, follower } = line;
  const message = admission.create({
    messageId: state.newId(),
    senderPeer: follower.senderPeer?.(),
    textHash: textHashOf(state, request.text),
    admittedAt: state.clock.now(),
  });
  const accepted: InboxMessageAnswer = {
    id: message.id,
    receipt: "accepted",
    ahead: admission.ahead,
    from: message.from,
    durable: true,
  };
  message.answers = [accepted];
  try {
    insertRow(state, message);
  } catch (error) {
    state.logger.error("the turn inbox could not store a message, so it is refused", {
      seat: state.seat,
      id: request.id,
      error,
    });
    deliver(
      state,
      follower,
      storeFailed(request.id, "seatd could not store it, and nothing of it was typed"),
    );
    return undefined;
  }
  message.followers.add(follower);
  state.byId.set(message.id, message);
  state.messages.push(message);
  state.onAccepted?.();
  tell(state, message, accepted);
  return message;
}

/**
 * A message line. An id the queue holds, or the store kept, replays with the same words and is refused `id-conflict`
 * with others, to that connection only. A new id is stored, then accepted, and answered as the queue's new message.
 */
function admitLine<Message extends AnsweredMessage>(
  state: AdmittingState<Message>,
  line: { readonly request: MessageLine; readonly follower: InboxFollower },
  admission: Admission<Message>,
): Message | undefined {
  const { request, follower } = line;
  const known = state.byId.get(request.id);
  if (known !== undefined) {
    if (known.text === request.text) {
      replay(state, known, follower);
    } else {
      deliver(state, follower, idConflict(request.id));
    }
    return undefined;
  }
  if (replayFromStore(state, { id: request.id, text: request.text, follower })) {
    return undefined;
  }
  return admitNew(state, line, admission);
}

export { admitLine, replayFromStore, statusFromStore, storedNow, unheldReason };
