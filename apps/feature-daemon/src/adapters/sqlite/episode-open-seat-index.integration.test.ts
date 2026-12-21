import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "./episode.sqlite.ts";
import { OPEN_EPISODES_BY_SEAT_MIGRATION_SQL } from "./episode-schema.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";

/*
 * Schema 32 (#112): a seat's open episodes are read through an index of the open ones by seat, and a database
 * a schema-31 daemon wrote reads the same episodes after the upgrade as before it.
 */

const SCHEMA_BEFORE_INDEX = SEATD_MIGRATIONS.indexOf(OPEN_EPISODES_BY_SEAT_MIGRATION_SQL);
const OPEN_OF_SEAT_SQL = "SELECT id FROM episodes WHERE end_reason IS NULL AND seat = ? ORDER BY id ASC";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`invalid seat name: ${raw}`);
  }
  return parsed.value;
}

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
  migrate(database, SEATD_MIGRATIONS.slice(0, SCHEMA_BEFORE_INDEX), SCHEMA_BEFORE_INDEX);
  database.run("INSERT INTO daemon_runs (id, pid, started_at) VALUES (1, 100, 1000)");
  database.run(
    "INSERT INTO episodes (id, daemon_run_id, seat, provider, pid, started_at, ended_at, end_reason) VALUES (1, 1, 'alpha', '/bin/sh', 101, 1000, 1500, 'natural')",
  );
  database.run(
    "INSERT INTO episodes (id, daemon_run_id, seat, provider, pid, started_at) VALUES (2, 1, 'beta', '/bin/sh', 102, 1000)",
  );
  database.run(
    "INSERT INTO episodes (id, daemon_run_id, seat, provider, pid, started_at) VALUES (3, 1, 'alpha', '/bin/sh', 103, 2000)",
  );
  return database;
}

function openIdsOf(database: Database, seat: string): readonly number[] {
  return database
    .query<{ id: number }, [string]>(OPEN_OF_SEAT_SQL)
    .all(seat)
    .map((row) => row.id);
}

function planOf(database: Database): string {
  return database
    .query<{ detail: string }, [string]>(`EXPLAIN QUERY PLAN ${OPEN_OF_SEAT_SQL}`)
    .all("alpha")
    .map((row) => row.detail)
    .join("\n");
}

test("the index of open episodes by seat is the last migration, and the schema the build names", () => {
  expect(SCHEMA_BEFORE_INDEX).toBe(SEATD_MIGRATIONS.length - 1);
});

test("a schema-31 database upgrades to read a seat's open episodes through the index, with the same rows", () => {
  using database = schema31Database();
  const before = { alpha: openIdsOf(database, "alpha"), beta: openIdsOf(database, "beta") };
  expect(planOf(database)).not.toContain("episodes_open_seat");
  migrate(database, SEATD_MIGRATIONS.slice(SCHEMA_BEFORE_INDEX), SEATD_MIGRATIONS.length);
  expect(planOf(database)).toContain("episodes_open_seat");
  expect({ alpha: openIdsOf(database, "alpha"), beta: openIdsOf(database, "beta") }).toEqual(before);
  const runs = createDaemonRunRepositorySqlite({ database });
  const previous = runs.previous();
  if (previous === undefined) {
    throw new Error("expected the seeded daemon run");
  }
  const episodes = createEpisodeRepositorySqlite({ database, daemonRun: () => previous.id });
  expect(episodes.openOf(seatNamed("alpha")).map((episode) => Number(episode.id))).toEqual([...before.alpha]);
});

test("an episode that ends leaves the index, so the seat reads no open episode", () => {
  using database = schema31Database();
  migrate(database, SEATD_MIGRATIONS.slice(SCHEMA_BEFORE_INDEX), SEATD_MIGRATIONS.length);
  database.run("UPDATE episodes SET ended_at = 3000, end_reason = 'natural' WHERE seat = 'beta'");
  expect(openIdsOf(database, "beta")).toEqual([]);
});
