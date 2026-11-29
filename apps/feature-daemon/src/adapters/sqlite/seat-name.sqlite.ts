import type { Database } from "bun:sqlite";
import type { SeatNameRepository, StoredSeatName } from "#features/seats/seat-name.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { mintEpisodeId, readSeatName } from "./row-values.policy.ts";

/**
 * The renames of running seats (33-session-names.md section 5), one row per launched name, kept while the episode
 * that was running at the rename runs, so the daemon that takes the seat over from the terminal holder calls it by
 * its new name.
 */
const SEAT_NAMES_MIGRATION_SQL = `CREATE TABLE seat_names (
  seat TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE, episode_id INTEGER NOT NULL
);`;

interface SeatNameRow {
  readonly seat: string;
  readonly name: string;
  readonly episode: number;
}

export function createSeatNameRepositorySqlite(database: Database): SeatNameRepository {
  const all = database.query<SeatNameRow, []>(
    "SELECT seat, name, episode_id AS episode FROM seat_names ORDER BY rowid ASC",
  );
  const write = database.query("INSERT OR REPLACE INTO seat_names (seat, name, episode_id) VALUES (?, ?, ?)");
  const remove = database.query("DELETE FROM seat_names WHERE seat = ?");
  return {
    list: (): readonly StoredSeatName[] =>
      all.all().map((row) => ({
        seat: readSeatName(row.seat),
        name: readSeatName(row.name),
        episode: mintEpisodeId(row.episode),
      })),
    put: (entry: StoredSeatName): void => {
      write.run(entry.seat, entry.name, entry.episode);
    },
    remove: (seat: SeatName): void => {
      remove.run(seat);
    },
  };
}

export { SEAT_NAMES_MIGRATION_SQL };
