import { isJsonRecord } from "#kernel/json-shape.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { TurnInboxRepository } from "./turn-inbox.repository.ts";
import { NO_TURN_ITEM, type StoredAnswer, type StoredTurnMessage, type WallMs } from "./turn-inbox.types.ts";

interface Kept {
  /** The order it came in, never given twice, as SQLite's AUTOINCREMENT gives it. */
  readonly seq: number;
  message: StoredTurnMessage;
}

interface Inbox {
  readonly byMessageId: Map<string, Kept>;
  /** The seat and id of each message, to its `messageId`. */
  readonly bySeatId: Map<string, string>;
  nextSeq: number;
}

function seatKeyOf(seat: SeatName, id: string): string {
  return JSON.stringify([seat, id]);
}

/** Each answer as SQLite gives it back: one JSON object's text, as `JSON.stringify` writes it. Throws on any other. */
function answersAsStored(message: StoredTurnMessage): readonly StoredAnswer[] {
  return message.answers.map((answer) => {
    const parsed: unknown = JSON.parse(answer);
    if (!isJsonRecord(parsed)) {
      throw new Error(`turn message ${message.messageId} has an answer that is not one JSON object`);
    }
    return JSON.stringify(parsed);
  });
}

/**
 * A message as the store keeps it: its answers as stored, and no words once it is over. A message at stage `final`
 * is over, so one without `finalAt` is refused, as migration 21's CHECK refuses it.
 */
function storedFormOf(message: StoredTurnMessage): StoredTurnMessage {
  if (message.stage === "final" && message.finalAt === undefined) {
    throw new Error(`turn message ${message.messageId} is at stage final and not over`);
  }
  const answers = answersAsStored(message);
  if (message.finalAt === undefined) {
    return { ...message, answers };
  }
  return { ...message, answers, text: "", sent: NO_TURN_ITEM };
}

function insert(inbox: Inbox, message: StoredTurnMessage): void {
  const seatKey = seatKeyOf(message.seat, message.id);
  if (inbox.byMessageId.has(message.messageId)) {
    throw new Error(`turn message ${message.messageId} is already stored`);
  }
  if (inbox.bySeatId.has(seatKey)) {
    throw new Error(`seat ${message.seat} already holds a message with id ${message.id}`);
  }
  inbox.byMessageId.set(message.messageId, { seq: inbox.nextSeq, message: storedFormOf(message) });
  inbox.bySeatId.set(seatKey, message.messageId);
  inbox.nextSeq += 1;
}

function update(inbox: Inbox, message: StoredTurnMessage): void {
  const kept = inbox.byMessageId.get(message.messageId);
  if (kept === undefined) {
    throw new Error(`turn message ${message.messageId} is not stored`);
  }
  if (kept.message.finalAt !== undefined && message.finalAt === undefined) {
    throw new Error(`turn message ${message.messageId} is over and does not open again`);
  }
  kept.message = storedFormOf({
    ...kept.message,
    stage: message.stage,
    answers: message.answers,
    seam: message.seam,
    text: message.text,
    sent: message.sent,
    updatedAt: message.updatedAt,
    finalAt: message.finalAt,
  });
}

function listOpen(inbox: Inbox, seat?: SeatName): readonly StoredTurnMessage[] {
  return [...inbox.byMessageId.values()]
    .filter(
      (kept) => kept.message.finalAt === undefined && (seat === undefined || kept.message.seat === seat),
    )
    .sort((left, right) => left.seq - right.seq)
    .map((kept) => kept.message);
}

function prune(inbox: Inbox, overBy: WallMs): number {
  const pruned = [...inbox.byMessageId.values()].filter(
    (kept) => kept.message.finalAt !== undefined && kept.message.finalAt <= overBy,
  );
  for (const { message } of pruned) {
    inbox.byMessageId.delete(message.messageId);
    inbox.bySeatId.delete(seatKeyOf(message.seat, message.id));
  }
  return pruned.length;
}

/** The turn inbox in memory, for tests: the contract the SQLite adapter keeps, with nothing outliving it. */
export function createTurnInboxRepositoryMemory(): TurnInboxRepository {
  const inbox: Inbox = { byMessageId: new Map(), bySeatId: new Map(), nextSeq: 1 };
  const findByMessageId = (messageId: string): StoredTurnMessage | undefined =>
    inbox.byMessageId.get(messageId)?.message;
  return {
    insert: (message: StoredTurnMessage): void => insert(inbox, message),
    update: (message: StoredTurnMessage): void => update(inbox, message),
    openOf: (seat: SeatName): readonly StoredTurnMessage[] => listOpen(inbox, seat),
    listOpen: (): readonly StoredTurnMessage[] => listOpen(inbox),
    find: (seat: SeatName, id: string): StoredTurnMessage | undefined => {
      const messageId = inbox.bySeatId.get(seatKeyOf(seat, id));
      if (messageId === undefined) {
        return undefined;
      }
      return findByMessageId(messageId);
    },
    findByMessageId,
    prune: (overBy: WallMs): number => prune(inbox, overBy),
  };
}
