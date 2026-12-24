import { Database, type Statement } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite, episodeStatements } from "./episode.sqlite.ts";
import { recoveryQueries } from "./episode-recovery.sqlite.ts";
import { OPEN_EPISODES_BY_SEAT_MIGRATION_SQL } from "./episode-schema.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/*
 * What a running daemon asks of its episodes takes a few pages of the file, however many of them it holds. The table is
 * thousands of pages, and to read them all from a busy disk holds up the daemon's main loop, and with it every request.
 */

const SCHEMA_BEFORE_INDEXES = SEATD_MIGRATIONS.indexOf(OPEN_EPISODES_BY_SEAT_MIGRATION_SQL);
/** The processes of the episodes an older daemon wrote. */
const ALPHA_BEFORE = 101;
const BETA = 102;
const ALPHA_NOW = 103;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`invalid seat name: ${raw}`);
  }
  return parsed.value;
}

/** A line of a plan that goes through a table, which it calls by its alias in a statement that gives it one. */
const READS_A_TABLE = /^(?:SCAN|SEARCH) /u;
/** One row by its id, some of them by an index, or all that an index of the open episodes holds. */
const READS_FEW =
  /^SEARCH \S+ USING (?:INTEGER PRIMARY KEY \(rowid=\?\)|(?:COVERING )?INDEX )|^SCAN \S+ USING INDEX episodes_open$/u;

/** How SQLite reads the tables of a statement, one line for each time it goes through one. */
function readsOf(database: Database, statement: Statement): readonly string[] {
  return database
    .query<{ detail: string }, []>(`EXPLAIN QUERY PLAN ${String(statement)}`)
    .all()
    .map((row) => row.detail)
    .filter((detail) => READS_A_TABLE.test(detail));
}

test("nothing a running daemon asks of its episodes reads the whole table", () => {
  using seatd = openSeatdDatabase({ path: ":memory:" });
  // Those it asks only when it resumes the seats a stop ended.
  const askedOnResume = new Set(Object.keys(recoveryQueries(seatd.database)));
  const readingAll = Object.entries(episodeStatements(seatd.database))
    .filter(([name]) => !askedOnResume.has(name))
    .filter(([, statement]) => readsOf(seatd.database, statement).some((read) => !READS_FEW.test(read)))
    .map(([name]) => name);
  expect(readingAll).toEqual([]);
});

test("a seat's open episodes are found among the open ones, not among all it ever had", () => {
  using seatd = openSeatdDatabase({ path: ":memory:" });
  expect(readsOf(seatd.database, episodeStatements(seatd.database).selectOpenOf)).toEqual([
    "SEARCH episodes USING INDEX episodes_open_seat (seat=?)",
  ]);
});

function migrate(database: Database, migrations: readonly string[], version: number): void {
  database.transaction(() => {
    for (const migration of migrations) {
      database.run(migration);
    }
    database.run(`PRAGMA user_version = ${version}`);
  })();
}

/** A schema-31 file with two seats: one with an ended and an open episode, one with an open episode. */
function schema31Database(): Database {
  const database = new Database(":memory:", { strict: true });
  database.run("PRAGMA foreign_keys = ON");
  migrate(database, SEATD_MIGRATIONS.slice(0, SCHEMA_BEFORE_INDEXES), SCHEMA_BEFORE_INDEXES);
  database.run("INSERT INTO daemon_runs (id, pid, started_at) VALUES (1, 100, 1000)");
  database.run(
    `INSERT INTO episodes (daemon_run_id, seat, label, provider, pid, started_at, ended_at, end_reason) VALUES (1, 'alpha', 'first', '/bin/sh', ${ALPHA_BEFORE}, 1000, 1500, 'natural')`,
  );
  const open =
    "INSERT INTO episodes (daemon_run_id, seat, provider, pid, started_at) VALUES (1, ?, '/bin/sh', ?, 2000)";
  database.run(open, ["beta", BETA]);
  database.run(open, ["alpha", ALPHA_NOW]);
  return database;
}

test("the episodes a daemon from before the indexes wrote are found by seat and by label, open and ended", () => {
  using database = schema31Database();
  migrate(database, SEATD_MIGRATIONS.slice(SCHEMA_BEFORE_INDEXES), SEATD_MIGRATIONS.length);
  const run = createDaemonRunRepositorySqlite({ database }).previous();
  if (run === undefined) {
    throw new Error("expected the seeded daemon run");
  }
  const episodes = createEpisodeRepositorySqlite({ database, daemonRun: () => run.id });
  const [alpha, beta] = [seatNamed("alpha"), seatNamed("beta")];
  const openPidsOf = (seat: SeatName): readonly number[] =>
    episodes.openOf(seat).map((episode) => episode.pid);

  expect(openPidsOf(alpha)).toEqual([ALPHA_NOW]);
  expect(openPidsOf(beta)).toEqual([BETA]);
  expect(episodes.latestOf(alpha)?.pid).toBe(ALPHA_NOW);
  expect(episodes.latestLabeled("first")?.pid).toBe(ALPHA_BEFORE);
  expect(episodes.latestOf(seatNamed("gamma"))).toBeUndefined();

  database.run("UPDATE episodes SET ended_at = 3000, end_reason = 'natural' WHERE seat = 'beta'");
  expect(openPidsOf(beta)).toEqual([]);
  expect(episodes.latestOf(beta)?.pid).toBe(BETA);
});
