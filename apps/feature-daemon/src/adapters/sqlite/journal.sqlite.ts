import type { Database } from "bun:sqlite";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type {
  JournalBody,
  JournalEntry,
  JournalRepository,
  JournalSeq,
  StoredJournalEntry,
} from "#kernel/journal.repository.ts";
import { isJsonRecord } from "#kernel/json-shape.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { mintEpisodeId, mintJournalSeq, readSeatName } from "./row-values.policy.ts";

interface JournalRow {
  readonly seq: number;
  readonly at: number;
  readonly kind: string;
  readonly seat: string | null;
  readonly episodeId: number | null;
  readonly body: string;
}

function seatOf(raw: string | null): SeatName | undefined {
  if (raw === null) {
    return undefined;
  }
  return readSeatName(raw);
}

function episodeOf(raw: number | null): EpisodeId | undefined {
  if (raw === null) {
    return undefined;
  }
  return mintEpisodeId(raw);
}

/** The body column holds the JSON text of an object, which is what `JournalBody` is. */
function isJournalBody(value: unknown): value is JournalBody {
  return isJsonRecord(value);
}

function bodyOf(text: string): JournalBody {
  const parsed: unknown = JSON.parse(text);
  if (!isJournalBody(parsed)) {
    throw new Error(`a journal body is not a JSON object: ${text}`);
  }
  return parsed;
}

/** Finds the oldest records without reading the journal through, as its hourly pruning does on the main loop. */
export const JOURNAL_AT_MIGRATION_SQL = "CREATE INDEX journal_at ON journal(at);";

/** The lifecycle journal in `seatd.db`, table `journal` (08-repositories-and-storage.md). */
export function createJournalRepositorySqlite(options: {
  readonly database: Database;
  /** Stamps each append, as the memory adapter's `now` does. */
  now(): number;
}): JournalRepository {
  const { database, now } = options;
  const insertEntry = database.query<
    Record<string, never>,
    [number, string, string | null, number | null, string]
  >("INSERT INTO journal (at, kind, seat, episode_id, body) VALUES (?, ?, ?, ?, ?)");
  const selectSince = database.query<JournalRow, [number, number]>(
    "SELECT seq, at, kind, seat, episode_id AS episodeId, body FROM journal WHERE seq > ? ORDER BY seq ASC LIMIT ?",
  );

  const deleteOver = database.query<Record<string, never>, [number, number]>(
    "DELETE FROM journal WHERE seq IN (SELECT seq FROM journal INDEXED BY journal_at WHERE at <= ? AND seq < (SELECT MAX(seq) FROM journal) ORDER BY at, seq LIMIT ?)",
  );

  return {
    append: (entry: JournalEntry): JournalSeq => {
      const written = insertEntry.run(
        now(),
        entry.kind,
        entry.seat ?? null,
        entry.episode ?? null,
        JSON.stringify(entry.body),
      );
      return mintJournalSeq(written.lastInsertRowid);
    },
    since: (seq: JournalSeq, limit: number): readonly StoredJournalEntry[] =>
      selectSince.all(seq, limit).map(
        (row): StoredJournalEntry => ({
          seq: mintJournalSeq(row.seq),
          at: row.at,
          kind: row.kind,
          seat: seatOf(row.seat),
          episode: episodeOf(row.episodeId),
          body: bodyOf(row.body),
        }),
      ),
    prune: (overBy: number, limit: number): number => deleteOver.run(overBy, limit).changes,
  };
}
