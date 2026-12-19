import type { Database, Statement } from "bun:sqlite";
import type { DoneRepository } from "#features/done/done.repository.ts";
import type {
  ClearedWork,
  DoneRecord,
  RecordedMessageKey,
  RunWork,
  WorkMessageKey,
} from "#features/done/done.types.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { mintEpisodeId, readSeatName } from "./row-values.policy.ts";

/**
 * A seat's own Done (docs/architecture.md, "A seat's own Done"): each run's final result, at most one and never
 * replaced, and each run's current work, both keyed by episode so nothing moves to a later run under the same
 * name, and the work id each message carried, keyed by its outbox id, with the key it was accepted under. A run's work
 * cleared by a later input stays, marked cleared, so a refusal can say why. Nothing is deleted when a run ends.
 */
const SEAT_DONE_MIGRATION_SQL = `CREATE TABLE seat_results (
  episode_id INTEGER PRIMARY KEY,
  seat       TEXT NOT NULL,
  result     TEXT NOT NULL,
  done_at    INTEGER NOT NULL,
  work_id    TEXT
);
CREATE TABLE seat_work (
  episode_id INTEGER PRIMARY KEY,
  work_id    TEXT NOT NULL,
  set_at     INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  is_cleared INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE message_work (
  message_id      TEXT PRIMARY KEY,
  episode_id      INTEGER NOT NULL,
  work_id         TEXT NOT NULL,
  recipient       TEXT,
  idempotency_key TEXT
);
CREATE INDEX message_work_by_key ON message_work (recipient, idempotency_key);`;

/**
 * Name-addressed caller keys accepted for each run (tagged and untagged alike). Keeping keys in their own table
 * lets a folded rename add the new name as an alias without erasing the original accepted address, while
 * `accepted_order` preserves which message was accepted first under a key.
 */
const SEAT_DONE_KEYS_MIGRATION_SQL = `CREATE TABLE message_keys (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  accepted_order  INTEGER NOT NULL,
  episode_id      INTEGER NOT NULL,
  recipient       TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  UNIQUE (recipient, idempotency_key, message_id)
);
CREATE INDEX message_keys_by_key ON message_keys (recipient, idempotency_key, accepted_order, seq);
CREATE INDEX message_keys_by_episode ON message_keys (episode_id);
INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id)
  SELECT rowid, episode_id, recipient, idempotency_key, message_id
  FROM message_work
  WHERE recipient IS NOT NULL AND idempotency_key IS NOT NULL;`;

interface ResultRow {
  readonly episode: number;
  readonly seat: string;
  readonly result: string;
  readonly doneAt: number;
  readonly workId: string | null;
}

interface WorkRow {
  readonly episode: number;
  readonly workId: string;
  readonly setAt: number;
  readonly messageId: string;
}

function recordOf(row: ResultRow): DoneRecord {
  return {
    episode: mintEpisodeId(row.episode),
    seat: readSeatName(row.seat),
    result: row.result,
    doneAt: row.doneAt,
    workId: row.workId ?? undefined,
  };
}

/** The runs' work: each run's current work, the work a later input cleared, and each work message's id and key. */
type WorkStore = Omit<DoneRepository, "record" | "get">;

interface WorkQueries {
  readonly putWork: Statement<Record<string, never>, [number, string, number, string]>;
  readonly putMessageWork: Statement<
    Record<string, never>,
    [string, number, string, string | null, string | null]
  >;
  readonly nextKeyOrder: Statement<{ readonly nextOrder: number }, []>;
  readonly putMessageKey: Statement<Record<string, never>, [number, number, string, string, string]>;
  readonly markCleared: Statement<Record<string, never>, [number]>;
  readonly restoreCleared: Statement<Record<string, never>, [number, string, string]>;
  readonly aliasKeyed: Statement<Record<string, never>, [string, number]>;
  readonly selectWork: Statement<WorkRow, [number]>;
  readonly selectCleared: Statement<{ readonly workId: string }, [number]>;
  readonly selectKeyed: Statement<{ readonly messageId: string }, [string, string]>;
  readonly selectMessageWork: Statement<{ readonly workId: string }, [string]>;
}

function prepareWorkQueries(database: Database): WorkQueries {
  return {
    putWork: database.query<Record<string, never>, [number, string, number, string]>(
      "INSERT OR REPLACE INTO seat_work (episode_id, work_id, set_at, message_id, is_cleared) VALUES (?, ?, ?, ?, 0)",
    ),
    putMessageWork: database.query<
      Record<string, never>,
      [string, number, string, string | null, string | null]
    >(
      "INSERT OR REPLACE INTO message_work (message_id, episode_id, work_id, recipient, idempotency_key) VALUES (?, ?, ?, ?, ?)",
    ),
    nextKeyOrder: database.query<{ readonly nextOrder: number }, []>(
      "SELECT COALESCE(MAX(accepted_order), 0) + 1 AS nextOrder FROM message_keys",
    ),
    putMessageKey: database.query<Record<string, never>, [number, number, string, string, string]>(
      "INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id) VALUES (?, ?, ?, ?, ?)",
    ),
    markCleared: database.query<Record<string, never>, [number]>(
      "UPDATE seat_work SET is_cleared = 1 WHERE episode_id = ?",
    ),
    restoreCleared: database.query<Record<string, never>, [number, string, string]>(
      "UPDATE seat_work SET is_cleared = 0 WHERE episode_id = ? AND work_id = ? AND message_id = ? AND is_cleared = 1",
    ),
    aliasKeyed: database.query<Record<string, never>, [string, number]>(
      "INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id) SELECT accepted_order, episode_id, ?, idempotency_key, message_id FROM message_keys WHERE episode_id = ?",
    ),
    selectWork: database.query<WorkRow, [number]>(
      "SELECT episode_id AS episode, work_id AS workId, set_at AS setAt, message_id AS messageId FROM seat_work WHERE episode_id = ? AND is_cleared = 0",
    ),
    selectCleared: database.query<{ readonly workId: string }, [number]>(
      "SELECT work_id AS workId FROM seat_work WHERE episode_id = ? AND is_cleared = 1",
    ),
    // accepted_order orders the messages as they were accepted: the first under a key is the one a retry is answered with.
    selectKeyed: database.query<{ readonly messageId: string }, [string, string]>(
      "SELECT message_id AS messageId FROM message_keys WHERE recipient = ? AND idempotency_key = ? ORDER BY accepted_order ASC, seq ASC LIMIT 1",
    ),
    selectMessageWork: database.query<{ readonly workId: string }, [string]>(
      "SELECT work_id AS workId FROM message_work WHERE message_id = ?",
    ),
  };
}

function workRowOf(row: WorkRow | null): RunWork | undefined {
  if (row === null) {
    return;
  }
  return {
    episode: mintEpisodeId(row.episode),
    workId: row.workId,
    setAt: row.setAt,
    messageId: row.messageId,
  };
}

function workStoreOf(database: Database, get: DoneRepository["get"]): WorkStore {
  const sql = prepareWorkQueries(database);
  const revisions = new Map<EpisodeId, number>();
  let nextRevision = 1;
  const bump = (episode: EpisodeId): number => {
    const revision = nextRevision;
    nextRevision += 1;
    revisions.set(episode, revision);
    return revision;
  };
  const workOf = (episode: EpisodeId): RunWork | undefined => workRowOf(sql.selectWork.get(episode));
  const recordKeyInTx = (entry: RecordedMessageKey): void => {
    const order = sql.nextKeyOrder.get()?.nextOrder ?? 1;
    for (const recipient of entry.recipients) {
      sql.putMessageKey.run(order, entry.episode, recipient, entry.idempotencyKey, entry.messageId);
    }
  };
  return {
    setWork: (work: RunWork, key?: WorkMessageKey): void => {
      database.transaction(() => {
        sql.putWork.run(work.episode, work.workId, work.setAt, work.messageId);
        const { recipient = null, idempotencyKey = null } = key ?? {};
        sql.putMessageWork.run(work.messageId, work.episode, work.workId, recipient, idempotencyKey);
        if (key !== undefined) {
          recordKeyInTx({
            episode: work.episode,
            recipients: [key.recipient],
            idempotencyKey: key.idempotencyKey,
            messageId: work.messageId,
          });
        }
      })();
      bump(work.episode);
    },
    recordKey: (entry: RecordedMessageKey): void => {
      database.transaction(() => {
        recordKeyInTx(entry);
      })();
    },
    clearWork: (episode: EpisodeId): ClearedWork | undefined =>
      database.transaction(() => {
        const active = workOf(episode);
        sql.markCleared.run(episode);
        const revision = bump(episode);
        if (active === undefined) {
          return;
        }
        return { episode, work: active, revision };
      })(),
    restoreWork: (saved: ClearedWork): void => {
      if (revisions.get(saved.episode) !== saved.revision || get(saved.episode) !== undefined) {
        return;
      }
      sql.restoreCleared.run(saved.episode, saved.work.workId, saved.work.messageId);
      bump(saved.episode);
    },
    renameRecipient: (episode: EpisodeId, seat: SeatName): void => {
      sql.aliasKeyed.run(seat, episode);
    },
    clearedWorkOf: (episode: EpisodeId): string | undefined => sql.selectCleared.get(episode)?.workId,
    messageOfKey: (key: WorkMessageKey): string | undefined =>
      sql.selectKeyed.get(key.recipient, key.idempotencyKey)?.messageId,
    workOf,
    workOfMessage: (messageId: string): string | undefined => sql.selectMessageWork.get(messageId)?.workId,
  };
}

export function createDoneRepositorySqlite(database: Database): DoneRepository {
  const insert = database.query(
    "INSERT OR IGNORE INTO seat_results (episode_id, seat, result, done_at, work_id) VALUES (?, ?, ?, ?, ?)",
  );
  const select = database.query<ResultRow, [number]>(
    "SELECT episode_id AS episode, seat, result, done_at AS doneAt, work_id AS workId FROM seat_results WHERE episode_id = ?",
  );
  const get = (episode: EpisodeId): DoneRecord | undefined => {
    const row = select.get(episode);
    if (row === null) {
      return undefined;
    }
    return recordOf(row);
  };
  return {
    record: (entry: DoneRecord): DoneRecord => {
      insert.run(entry.episode, entry.seat, entry.result, entry.doneAt, entry.workId ?? null);
      return get(entry.episode) ?? entry;
    },
    get,
    ...workStoreOf(database, get),
  };
}

export { SEAT_DONE_KEYS_MIGRATION_SQL, SEAT_DONE_MIGRATION_SQL };
