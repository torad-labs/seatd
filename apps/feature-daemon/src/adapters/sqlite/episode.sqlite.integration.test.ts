import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { runEpisodeRepositoryContract } from "#features/seats/episode.repository.contract.ts";
import type { EpisodeRepository, NewEpisode } from "#features/seats/episode.repository.ts";
import { runOpenEpisodesContract } from "#features/seats/episode-open.contract.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "./episode.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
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

// The contract opens a database for each of its tests, and they all stay open until the file's tests are done.
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

function openMemoryDatabase(): Database {
  return openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database;
}

function sqliteEpisodes(): EpisodeRepository {
  const database = openMemoryDatabase();
  const runs = createDaemonRunRepositorySqlite({ database });
  const daemonRun = runs.start(RUN_STARTED_AT, DAEMON_PID);
  return createEpisodeRepositorySqlite({ database, daemonRun: () => daemonRun });
}

runEpisodeRepositoryContract("the SQLite episode repository", sqliteEpisodes);
runOpenEpisodesContract("the SQLite episode repository", sqliteEpisodes);

/** File-backed: the upgrade tests write an older schema's file, then open it as this seatd does. */
const EPISODE_TEMPORARY_ROOT = "/tmp/sqlite-adapter";

function labeledEpisode(seat: string, label: string): NewEpisode {
  const parsed = parseSeatName(seat);
  if (!parsed.ok) {
    throw new Error(`seat name in test setup is not canonical: ${seat}`);
  }
  return {
    seat: parsed.value,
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
  for (const migration of SEATD_MIGRATIONS.slice(0, version)) {
    older.run(migration);
  }
  older.run(`PRAGMA user_version = ${version}`);
  older.run("INSERT INTO daemon_runs (pid, started_at) VALUES (4242, 1000)");
  for (const episode of episodes) {
    older.run(
      "INSERT INTO episodes (daemon_run_id, seat, label, provider, pid, started_at, ended_at, end_reason) VALUES (1, ?, ?, '/usr/bin/claude', 4242, 1000, ?, ?)",
      [episode.seat, episode.label, ...endColumnsOf(episode.isEnded)],
    );
  }
  older.close();
}

const KILLED = { reason: "killed", at: ENDED_AT, exit: undefined, cause: undefined } as const;

function openEpisodes(database: Database): EpisodeRepository {
  const run = createDaemonRunRepositorySqlite({ database }).start(RUN_STARTED_AT, DAEMON_PID);
  return createEpisodeRepositorySqlite({ database, daemonRun: () => run });
}

describe("the SQLite episode label", () => {
  test("a label ended with its episode can be opened again, and both episodes keep it", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const episodes = openEpisodes(seatd.database);
    const first = episodes.open(labeledEpisode("eli-1", "ep-7"));
    episodes.stampTerminal(first, KILLED);

    const second = episodes.open(labeledEpisode("eli-1", "ep-7"));

    expect(episodes.hasLabel("ep-7")).toBe(true);
    expect(episodes.get(first)?.label).toBe("ep-7");
    expect(episodes.get(second)?.label).toBe("ep-7");
    expect(episodes.listOpen().map((open) => open.id)).toEqual([second]);
  });

  test("the database itself refuses a second open episode under one label", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const episodes = openEpisodes(seatd.database);
    episodes.open(labeledEpisode("eli-1", "ep-7"));

    expect(() => episodes.open(labeledEpisode("eli-2", "ep-7"))).toThrow();
    expect(episodes.listOpen()).toHaveLength(1);
  });
});

describe("the SQLite episode label in a database an older seatd wrote", () => {
  test("a database written before migration 5 frees the labels of its ended episodes when it is opened", () => {
    Bun.spawnSync(["mkdir", "-p", EPISODE_TEMPORARY_ROOT]);
    const path = `${EPISODE_TEMPORARY_ROOT}/episodes-${crypto.randomUUID()}.db`;
    try {
      // A seatd.db as the seatd before migration 5 left it: a labeled episode that ended, and one
      // still open when that daemon stopped.
      writeOlderDatabase(path, SCHEMA_BEFORE_LABEL_INDEX, [
        { seat: "eli-1", label: "ep-ended", isEnded: true },
        { seat: "eli-2", label: "ep-open", isEnded: false },
      ]);

      using seatd = openSeatdDatabase({ path });
      const episodes = openEpisodes(seatd.database);

      expect(episodes.hasLabel("ep-ended")).toBe(false);
      expect(() => episodes.open(labeledEpisode("eli-1", "ep-ended"))).not.toThrow();
      expect(episodes.hasLabel("ep-open")).toBe(true);
      expect(() => episodes.open(labeledEpisode("eli-3", "ep-open"))).toThrow();
    } finally {
      Bun.spawnSync(["rm", "-f", path, `${path}-wal`, `${path}-shm`]);
    }
  });

  test("a database written before migration 6 reads its episodes back with no labels, and stamps new ones", () => {
    Bun.spawnSync(["mkdir", "-p", EPISODE_TEMPORARY_ROOT]);
    const path = `${EPISODE_TEMPORARY_ROOT}/episodes-${crypto.randomUUID()}.db`;
    try {
      writeOlderDatabase(path, SCHEMA_BEFORE_LABELS_COLUMN, [
        { seat: "eli-1", label: "ep-old", isEnded: true },
      ]);

      using seatd = openSeatdDatabase({ path });
      const episodes = openEpisodes(seatd.database);
      const fresh = episodes.open({
        ...labeledEpisode("eli-2", "ep-new"),
        labels: { episodeLabel: "ep-new", run: "r-1" },
      });

      expect(episodes.get(OLDEST_EPISODE)?.labels).toEqual({});
      expect(episodes.get(OLDEST_EPISODE)?.label).toBe("ep-old");
      expect(episodes.get(fresh)?.labels).toEqual({ episodeLabel: "ep-new", run: "r-1" });
    } finally {
      Bun.spawnSync(["rm", "-f", path, `${path}-wal`, `${path}-shm`]);
    }
  });
});
