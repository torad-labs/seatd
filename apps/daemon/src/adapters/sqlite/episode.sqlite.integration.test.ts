import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { runEpisodeRepositoryContract } from "#features/seats/episode.repository.contract.ts";
import type { EpisodeRepository, NewEpisode } from "#features/seats/episode.repository.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { memoryDatabases } from "./_memory-database.ts";
import { migrate } from "./_older-schema.ts";
import { ownDatabasePath, removeOwnDatabase } from "./_own-database-file.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "./episode.sqlite.ts";
import { mintEpisodeId } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

const RUN_STARTED_AT = 1000;
const DAEMON_PID = 4242;
const ENDED_AT = 2000;
/** The schema version before migration 5, which made a label unique among open episodes only. */
const SCHEMA_BEFORE_LABEL_INDEX = 4;
/** The schema version before migration 6, which added the labels column. */
const SCHEMA_BEFORE_LABELS_COLUMN = 5;
/** The first episode an older file holds is its row 1. */
const OLDEST_EPISODE = mintEpisodeId(1);

const memoryDatabase = memoryDatabases();

function sqliteEpisodes(): EpisodeRepository {
  const database = memoryDatabase();
  const runs = createDaemonRunRepositorySqlite({ database });
  const daemonRun = runs.start(RUN_STARTED_AT, DAEMON_PID);
  return createEpisodeRepositorySqlite({ database, daemonRun: () => daemonRun });
}

runEpisodeRepositoryContract("the SQLite episode repository", sqliteEpisodes);

/** File-backed: the upgrade tests write an older schema's file, then open it as this seatd does. */

function labeledEpisode(seat: string, label: string): NewEpisode {
  return {
    seat: seatNamed(seat),
    label,
    provider: "/usr/bin/claude",
    pid: 4242,
    scope: undefined,
    startedAt: 1000,
    labels: { episodeLabel: label },
  };
}

/** The `ended_at` and `end_reason` columns of an episode that ended, or of one still open. */
function endColumnsOf(isEnded: boolean): [number | null, string | null] {
  if (isEnded) {
    return [ENDED_AT, "killed"];
  }
  return [null, null];
}

/**
 * A seatd.db as a seatd at schema `version` left it, its episodes written in that schema's own
 * columns: the repository of today writes the labels column, which an older file does not have.
 */
function writeOlderDatabase(
  path: string,
  version: number,
  episodes: readonly { readonly seat: string; readonly label: string; readonly isEnded: boolean }[],
): void {
  const older = new Database(path, { create: true, strict: true });
  older.run("PRAGMA foreign_keys = ON");
  migrate(older, { to: version });
  older.run("INSERT INTO daemon_runs (pid, started_at) VALUES (4242, 1000)");
  for (const episode of episodes) {
    older.run(
      "INSERT INTO episodes (daemon_run_id, seat, label, provider, pid, started_at, ended_at, end_reason) VALUES (1, ?, ?, '/usr/bin/claude', 4242, 1000, ?, ?)",
      [episode.seat, episode.label, ...endColumnsOf(episode.isEnded)],
    );
  }
  older.close();
}

function openEpisodes(database: Database): EpisodeRepository {
  const run = createDaemonRunRepositorySqlite({ database }).start(RUN_STARTED_AT, DAEMON_PID);
  return createEpisodeRepositorySqlite({ database, daemonRun: () => run });
}

describe("the SQLite episode label in a database an older seatd wrote", () => {
  test("a database written before migration 5 frees the labels of its ended episodes when it is opened", () => {
    const path = ownDatabasePath("sqlite-episodes");
    try {
      // A seatd.db as the seatd before migration 5 left it: a labeled episode that ended, and one
      // still open when that daemon stopped.
      writeOlderDatabase(path, SCHEMA_BEFORE_LABEL_INDEX, [
        { seat: "lab-1", label: "ep-ended", isEnded: true },
        { seat: "lab-2", label: "ep-open", isEnded: false },
      ]);

      using seatd = openSeatdDatabase({ path });
      const episodes = openEpisodes(seatd.database);

      expect(episodes.hasLabel("ep-ended")).toBe(false);
      expect(() => episodes.open(labeledEpisode("lab-1", "ep-ended"))).not.toThrow();
      expect(episodes.hasLabel("ep-open")).toBe(true);
      expect(() => episodes.open(labeledEpisode("lab-3", "ep-open"))).toThrow();
      expect(episodes.listOpenEpisodes().map((open) => `${open.seat}: ${open.label}`)).toEqual([
        "lab-2: ep-open",
        "lab-1: ep-ended",
      ]);
    } finally {
      removeOwnDatabase(path);
    }
  });

  test("a database written before migration 6 reads its episodes back with no labels, and stamps new ones", () => {
    const path = ownDatabasePath("sqlite-episodes");
    try {
      writeOlderDatabase(path, SCHEMA_BEFORE_LABELS_COLUMN, [
        { seat: "lab-1", label: "ep-old", isEnded: true },
      ]);

      using seatd = openSeatdDatabase({ path });
      const episodes = openEpisodes(seatd.database);
      const fresh = episodes.open({
        ...labeledEpisode("lab-2", "ep-new"),
        labels: { episodeLabel: "ep-new", run: "r-1" },
      });

      expect(episodes.get(OLDEST_EPISODE)?.labels).toEqual({});
      expect(episodes.get(OLDEST_EPISODE)?.label).toBe("ep-old");
      expect(episodes.get(fresh)?.labels).toEqual({ episodeLabel: "ep-new", run: "r-1" });
    } finally {
      removeOwnDatabase(path);
    }
  });
});
