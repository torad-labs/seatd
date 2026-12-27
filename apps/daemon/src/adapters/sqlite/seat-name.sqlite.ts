import type { Database } from "bun:sqlite";
import type { SeatNameRepository, StoredSeatName } from "#features/seats/seat-name.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { mintEpisodeId, readSeatName } from "./row-values.policy.ts";

/**
 * The renames of running seats (docs/architecture.md section 5), one row per launched name, kept while the episode
 * that was running at the rename runs, so the daemon that takes the seat over from the terminal holder calls it by
 * its new name.
 */
const SEAT_NAMES_MIGRATION_SQL = `CREATE TABLE seat_names (
  seat TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, episode_id INTEGER NOT NULL
);`;

/** Which renamed seats are pipe seats, whose rename waits for their caller to register the process again. */
const SEAT_NAME_PIPE_MIGRATION_SQL = "ALTER TABLE seat_names ADD COLUMN is_pipe INTEGER NOT NULL DEFAULT 0;";

interface SeatNameRow {
  readonly seat: string;
  readonly name: string;
  readonly episode: number;
  readonly isPipe: number;
}

export function createSeatNameRepositorySqlite(database: Database): SeatNameRepository {
  const all = database.query<SeatNameRow, []>(
    "SELECT seat, name, episode_id AS episode, is_pipe AS isPipe FROM seat_names ORDER BY rowid ASC",
  );
  const write = database.query(
    "INSERT OR REPLACE INTO seat_names (seat, name, episode_id, is_pipe) VALUES (?, ?, ?, ?)",
  );
  const remove = database.query("DELETE FROM seat_names WHERE seat = ?");
  return {
    list: (): readonly StoredSeatName[] =>
      all.all().map((row) => ({
        seat: readSeatName(row.seat),
        name: readSeatName(row.name),
        episode: mintEpisodeId(row.episode),
        isPipe: row.isPipe === 1,
      })),
    put: (entry: StoredSeatName): void => {
      write.run(entry.seat, entry.name, entry.episode, Number(entry.isPipe));
    },
    remove: (seat: SeatName): void => {
      remove.run(seat);
    },
  };
}

export { SEAT_NAME_PIPE_MIGRATION_SQL, SEAT_NAMES_MIGRATION_SQL };
