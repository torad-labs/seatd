import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import type { TurnInboxRepository } from "#features/messaging/turn-inbox.repository.ts";
import type {
  StoredTurnMessage,
  TurnInboxOrigin,
  TurnInboxStage,
  WallMs,
} from "#features/messaging/turn-inbox.types.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { readSeatName } from "./row-values.policy.ts";
import { answersCellOf, readAnswersCell, readItemCell, readSeamCell } from "./turn-inbox-cells.policy.ts";

const SELECT_LIST =
  "seat, id, message_id AS messageId, origin, sender, sender_peer AS senderPeer, text, item AS sentCell, text_hash AS textHash, run, stage, answers, seam, admitted_at AS admittedAt, updated_at AS updatedAt, final_at AS finalAt";

interface TurnInboxRow {
  readonly seat: string;
  readonly id: string;
  readonly messageId: string;
  readonly origin: string;
  readonly sender: string;
  readonly senderPeer: string | null;
  readonly text: string;
  readonly sentCell: string;
  readonly textHash: string;
  readonly run: number;
  readonly stage: string;
  readonly answers: string;
  readonly seam: string;
  readonly admittedAt: number;
  readonly updatedAt: number;
  readonly finalAt: number | null;
}

const ORIGINS: readonly TurnInboxOrigin[] = ["socket", "verb"];
const STAGES: readonly TurnInboxStage[] = [
  "waiting",
  "entering",
  "afterEnter",
  "entered",
  "returned",
  "final",
];

function isOrigin(value: string): value is TurnInboxOrigin {
  return ORIGINS.some((origin) => origin === value);
}

function isStage(value: string): value is TurnInboxStage {
  return STAGES.some((stage) => stage === value);
}

function readOrigin(row: TurnInboxRow): TurnInboxOrigin {
  if (!isOrigin(row.origin)) {
    throw new Error(`turn message ${row.messageId} has an unknown origin: ${row.origin}`);
  }
  return row.origin;
}

function readStage(row: TurnInboxRow): TurnInboxStage {
  if (!isStage(row.stage)) {
    throw new Error(`turn message ${row.messageId} has an unknown stage: ${row.stage}`);
  }
  return row.stage;
}

function toMessage(row: TurnInboxRow): StoredTurnMessage {
  const isOver = row.finalAt !== null;
  return {
    messageId: row.messageId,
    seat: readSeatName(row.seat),
    id: row.id,
    origin: readOrigin(row),
    sender: row.sender,
    ...(row.senderPeer !== null && { senderPeer: JSON.parse(row.senderPeer) }),
    text: row.text,
    sent: readItemCell(row.sentCell, { messageId: row.messageId, isOver }),
    textHash: row.textHash,
    run: row.run,
    stage: readStage(row),
    answers: readAnswersCell(row.answers, row.messageId),
    seam: readSeamCell(row.seam, row.messageId),
    admittedAt: row.admittedAt,
    updatedAt: row.updatedAt,
    finalAt: row.finalAt ?? undefined,
  };
}

function readOpenRows(rows: readonly TurnInboxRow[], logger: Pick<Logger, "warn">): StoredTurnMessage[] {
  const messages: StoredTurnMessage[] = [];
  for (const row of rows) {
    try {
      messages.push(toMessage(row));
    } catch (error) {
      let errorType: string = typeof error;
      if (error instanceof Error) {
        errorType = error.name;
      }
      // Cell decoding errors can include fragments of private JSON. Identify the row without logging its contents.
      logger.warn("skipping an unreadable turn inbox row", {
        seat: row.seat,
        messageId: row.messageId,
        errorType,
      });
    }
  }
  return messages;
}

/** The words a row keeps: none once the message is over. */
function wordsOf(message: StoredTurnMessage): { readonly text: string; readonly sentCell: string } {
  if (message.finalAt !== undefined) {
    return { text: "", sentCell: "{}" };
  }
  return { text: message.text, sentCell: JSON.stringify(message.sent) };
}

function senderCell(message: StoredTurnMessage): string | null {
  if (message.senderPeer === undefined) {
    return null;
  }
  return JSON.stringify(message.senderPeer);
}

function insertValuesOf(message: StoredTurnMessage): SQLQueryBindings[] {
  const words = wordsOf(message);
  return [
    message.seat,
    message.id,
    message.messageId,
    message.origin,
    message.sender,
    senderCell(message),
    words.text,
    words.sentCell,
    message.textHash,
    message.run,
    message.stage,
    answersCellOf(message.answers, message.messageId),
    JSON.stringify(message.seam),
    message.admittedAt,
    message.updatedAt,
    message.finalAt ?? null,
  ];
}

function updateValuesOf(message: StoredTurnMessage): SQLQueryBindings[] {
  const words = wordsOf(message);
  const finalAt = message.finalAt ?? null;
  return [
    message.stage,
    answersCellOf(message.answers, message.messageId),
    JSON.stringify(message.seam),
    words.text,
    words.sentCell,
    message.updatedAt,
    finalAt,
    message.messageId,
    finalAt,
  ];
}

interface TurnInboxStatements {
  readonly insertStmt: Statement<Record<string, never>, SQLQueryBindings[]>;
  readonly updateStmt: Statement<Record<string, never>, SQLQueryBindings[]>;
  readonly selectOpen: Statement<TurnInboxRow, [string]>;
  readonly listOpen: Statement<TurnInboxRow, []>;
  readonly selectBySeatId: Statement<TurnInboxRow, [string, string]>;
  readonly selectByMessageId: Statement<TurnInboxRow, [string]>;
  readonly deleteOver: Statement<Record<string, never>, [number]>;
}

function prepareStatements(database: Database): TurnInboxStatements {
  return {
    insertStmt: database.query<Record<string, never>, SQLQueryBindings[]>(
      "INSERT INTO turn_inbox (seat, id, message_id, origin, sender, sender_peer, text, item, text_hash, run, stage, answers, seam, admitted_at, updated_at, final_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ),
    // A row that is over is rewritten only by a write that keeps it over: the last condition is the new final_at.
    updateStmt: database.query<Record<string, never>, SQLQueryBindings[]>(
      "UPDATE turn_inbox SET stage = ?, answers = ?, seam = ?, text = ?, item = ?, updated_at = ?, final_at = ? WHERE message_id = ? AND (final_at IS NULL OR ? IS NOT NULL)",
    ),
    selectOpen: database.query<TurnInboxRow, [string]>(
      `SELECT ${SELECT_LIST} FROM turn_inbox WHERE seat = ? AND final_at IS NULL ORDER BY seq ASC`,
    ),
    listOpen: database.query<TurnInboxRow, []>(
      `SELECT ${SELECT_LIST} FROM turn_inbox WHERE final_at IS NULL ORDER BY seq ASC`,
    ),
    selectBySeatId: database.query<TurnInboxRow, [string, string]>(
      `SELECT ${SELECT_LIST} FROM turn_inbox WHERE seat = ? AND id = ?`,
    ),
    selectByMessageId: database.query<TurnInboxRow, [string]>(
      `SELECT ${SELECT_LIST} FROM turn_inbox WHERE message_id = ?`,
    ),
    deleteOver: database.query<Record<string, never>, [number]>(
      "DELETE FROM turn_inbox WHERE final_at IS NOT NULL AND final_at <= ?",
    ),
  };
}

/**
 * Migration 21: the turn inbox's messages (35-durable-turn-inbox.md section 3.1). A build from before it refuses a
 * store at schema 21, so rolling back past it needs the store from before it. It only creates, and touches no row
 * of any other table.
 *
 * `seq` is the order messages came in, never reused. `seat` is the name the seat's process was launched under, `id`
 * the caller's idempotency key, `message_id` seatd's uuid, which sendMessage answers with. `sender` is the line's
 * `from` or the verb's principal: a label. `text` is what is entered and `item` his words and files as sent, a JSON
 * object; once the message is over they are `''` and `'{}'`. `text_hash` is the SHA-256 of his words and his files'
 * paths as admitted. `run` is which run of the seat it was sent to (section 5.3). `answers` is a JSON array of every
 * answer so far, as it was written, and `seam` a JSON object of the facts of the seam that carries it (section 4).
 * `final_at` is when it was over, NULL until then.
 *
 * Two CHECKs beyond section 3.1's table hold what being over means. A message at stage `final` is over, so it has a
 * `final_at`; the converse does not hold, since a settled message is over at stage `entered` (section 5.2, T16). And
 * a message that is over keeps no words.
 */
export const TURN_INBOX_MIGRATION_SQL = `
  CREATE TABLE turn_inbox (
    seq         INTEGER PRIMARY KEY AUTOINCREMENT,
    seat        TEXT NOT NULL,
    id          TEXT NOT NULL,
    message_id  TEXT NOT NULL UNIQUE,
    origin      TEXT NOT NULL CHECK (origin IN ('socket', 'verb')),
    sender      TEXT NOT NULL,
    text        TEXT NOT NULL,
    item        TEXT NOT NULL,
    text_hash   TEXT NOT NULL,
    run         INTEGER NOT NULL,
    stage       TEXT NOT NULL CHECK (stage IN
                  ('waiting', 'entering', 'afterEnter', 'entered', 'returned', 'final')),
    answers     TEXT NOT NULL,
    seam        TEXT NOT NULL,
    admitted_at INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL,
    final_at    INTEGER,
    UNIQUE (seat, id),
    CHECK (stage <> 'final' OR final_at IS NOT NULL),
    CHECK (final_at IS NULL OR (text = '' AND item = '{}'))
  );
  CREATE INDEX turn_inbox_open ON turn_inbox(seat, seq) WHERE final_at IS NULL;
  CREATE INDEX turn_inbox_over ON turn_inbox(final_at) WHERE final_at IS NOT NULL;
`;

/** The turn inbox in seatd.db (35-durable-turn-inbox.md section 3). */
export function createTurnInboxRepositorySqlite(options: {
  readonly database: Database;
  readonly logger: Pick<Logger, "warn">;
}): TurnInboxRepository {
  const { insertStmt, updateStmt, selectOpen, listOpen, selectBySeatId, selectByMessageId, deleteOver } =
    prepareStatements(options.database);

  return {
    insert: (message: StoredTurnMessage): void => {
      insertStmt.run(...insertValuesOf(message));
    },

    update: (message: StoredTurnMessage): void => {
      const written = updateStmt.run(...updateValuesOf(message));
      if (written.changes === 1) {
        return;
      }
      if (selectByMessageId.get(message.messageId) === null) {
        throw new Error(`turn message ${message.messageId} is not stored`);
      }
      throw new Error(`turn message ${message.messageId} is over and does not open again`);
    },

    openOf: (seat: SeatName): readonly StoredTurnMessage[] =>
      readOpenRows(selectOpen.all(seat), options.logger),
    listOpen: (): readonly StoredTurnMessage[] => readOpenRows(listOpen.all(), options.logger),

    find: (seat: SeatName, id: string): StoredTurnMessage | undefined => {
      const row = selectBySeatId.get(seat, id);
      if (row === null) {
        return undefined;
      }
      return toMessage(row);
    },

    findByMessageId: (messageId: string): StoredTurnMessage | undefined => {
      const row = selectByMessageId.get(messageId);
      if (row === null) {
        return undefined;
      }
      return toMessage(row);
    },

    prune: (overBy: WallMs): number => deleteOver.run(overBy).changes,
  };
}
