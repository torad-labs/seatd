import type { Database } from "bun:sqlite";
import type { DoneRepository } from "#features/done/done.repository.ts";
import type { DoneRecord, RunWork, WorkMessageKey } from "#features/done/done.types.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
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

function workStoreOf(database: Database): WorkStore {
  const putWork = database.query(
    "INSERT OR REPLACE INTO seat_work (episode_id, work_id, set_at, message_id, is_cleared) VALUES (?, ?, ?, ?, 0)",
  );
  const putMessageWork = database.query(
    "INSERT OR REPLACE INTO message_work (message_id, episode_id, work_id, recipient, idempotency_key) VALUES (?, ?, ?, ?, ?)",
  );
  const markCleared = database.query("UPDATE seat_work SET is_cleared = 1 WHERE episode_id = ?");
  const selectWork = database.query<WorkRow, [number]>(
    "SELECT episode_id AS episode, work_id AS workId, set_at AS setAt, message_id AS messageId FROM seat_work WHERE episode_id = ? AND is_cleared = 0",
  );
  const selectCleared = database.query<{ readonly workId: string }, [number]>(
    "SELECT work_id AS workId FROM seat_work WHERE episode_id = ? AND is_cleared = 1",
  );
  // rowid orders the messages as they were accepted: the first under a key is the one a retry is answered with.
  const selectKeyed = database.query<{ readonly messageId: string }, [string, string]>(
    "SELECT message_id AS messageId FROM message_work WHERE recipient = ? AND idempotency_key = ? ORDER BY rowid LIMIT 1",
  );
  const selectMessageWork = database.query<{ readonly workId: string }, [string]>(
    "SELECT work_id AS workId FROM message_work WHERE message_id = ?",
  );
  return {
    setWork: (work: RunWork, key?: WorkMessageKey): void => {
      database.transaction(() => {
        putWork.run(work.episode, work.workId, work.setAt, work.messageId);
        const { recipient = null, idempotencyKey = null } = key ?? {};
        putMessageWork.run(work.messageId, work.episode, work.workId, recipient, idempotencyKey);
      })();
    },
    clearWork: (episode: EpisodeId): void => {
      markCleared.run(episode);
    },
    clearedWorkOf: (episode: EpisodeId): string | undefined => selectCleared.get(episode)?.workId,
    messageOfKey: (key: WorkMessageKey): string | undefined =>
      selectKeyed.get(key.recipient, key.idempotencyKey)?.messageId,
    workOf: (episode: EpisodeId): RunWork | undefined => {
      const row = selectWork.get(episode);
      if (row === null) {
        return undefined;
      }
      return {
        episode: mintEpisodeId(row.episode),
        workId: row.workId,
        setAt: row.setAt,
        messageId: row.messageId,
      };
    },
    workOfMessage: (messageId: string): string | undefined => selectMessageWork.get(messageId)?.workId,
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
    ...workStoreOf(database),
  };
}

export { SEAT_DONE_MIGRATION_SQL };
