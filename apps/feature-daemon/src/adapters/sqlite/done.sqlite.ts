import type { Database } from "bun:sqlite";
import type { DoneRepository } from "#features/done/done.repository.ts";
import type { DoneRecord, RunWork } from "#features/done/done.types.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { mintEpisodeId, readSeatName } from "./row-values.policy.ts";

/**
 * A seat's own Done (docs/architecture.md, "A seat's own Done"): each run's final result, at most one and never
 * replaced, and each run's current work, both keyed by episode so nothing moves to a later run under the same
 * name. Nothing is deleted when a run ends.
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
  set_at     INTEGER NOT NULL
);`;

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

export function createDoneRepositorySqlite(database: Database): DoneRepository {
  const insert = database.query(
    "INSERT OR IGNORE INTO seat_results (episode_id, seat, result, done_at, work_id) VALUES (?, ?, ?, ?, ?)",
  );
  const select = database.query<ResultRow, [number]>(
    "SELECT episode_id AS episode, seat, result, done_at AS doneAt, work_id AS workId FROM seat_results WHERE episode_id = ?",
  );
  const putWork = database.query(
    "INSERT OR REPLACE INTO seat_work (episode_id, work_id, set_at) VALUES (?, ?, ?)",
  );
  const selectWork = database.query<WorkRow, [number]>(
    "SELECT episode_id AS episode, work_id AS workId, set_at AS setAt FROM seat_work WHERE episode_id = ?",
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
    setWork: (work: RunWork): void => {
      putWork.run(work.episode, work.workId, work.setAt);
    },
    workOf: (episode: EpisodeId): RunWork | undefined => {
      const row = selectWork.get(episode);
      if (row === null) {
        return undefined;
      }
      return { episode: mintEpisodeId(row.episode), workId: row.workId, setAt: row.setAt };
    },
  };
}

export { SEAT_DONE_MIGRATION_SQL };
