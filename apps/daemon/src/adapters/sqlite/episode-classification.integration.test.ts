import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { migrate } from "./_older-schema.ts";
import { createDaemonRunRepositorySqlite } from "./daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "./episode.sqlite.ts";
import { EPISODE_CLASSIFICATION_MIGRATION_SQL } from "./episode-schema.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

const SCHEMA_BEFORE_CLASSIFICATION = SEATD_MIGRATIONS.indexOf(EPISODE_CLASSIFICATION_MIGRATION_SQL);
const CHECK_FAILED = /CHECK constraint failed/u;
const START_TIME_MS = 1000;
const DAEMON_PID = 4242;

test("schema 30 episodes upgrade cleanly to interactive, non-ephemeral, empty tags", () => {
  const database = new Database(":memory:", { strict: true });
  try {
    database.run("PRAGMA foreign_keys = ON");
    database.transaction(() => {
      migrate(database, { to: SCHEMA_BEFORE_CLASSIFICATION });
      database.run("INSERT INTO daemon_runs (id, pid, started_at) VALUES (1, 100, 1000)");
      database.run(
        "INSERT INTO episodes (id, daemon_run_id, seat, provider, pid, started_at) VALUES (1, 1, 'legacy-seat', '/bin/sh', 101, 1000)",
      );
      migrate(database, { from: SCHEMA_BEFORE_CLASSIFICATION, to: SEATD_MIGRATIONS.length });
    })();
    const runs = createDaemonRunRepositorySqlite({ database });
    const previous = runs.previous();
    if (previous === undefined) {
      throw new Error("expected seeded daemon run");
    }
    const episodes = createEpisodeRepositorySqlite({ database, daemonRun: () => previous.id });
    const [legacy] = episodes.openOf(seatNamed("legacy-seat"));
    expect(legacy).toMatchObject({ kind: "interactive", isEphemeral: false, tags: {} });
  } finally {
    database.close();
  }
});

test("classification round-trips through SQLite and CHECK constraints reject invalid values", () => {
  using seatd = openSeatdDatabase({ path: ":memory:" });
  const runs = createDaemonRunRepositorySqlite({ database: seatd.database });
  const run = runs.start(START_TIME_MS, DAEMON_PID);
  const episodes = createEpisodeRepositorySqlite({ database: seatd.database, daemonRun: () => run });
  const id = episodes.open({
    seat: seatNamed("worker-a"),
    label: undefined,
    provider: "/bin/sh",
    pid: 202,
    scope: undefined,
    startedAt: 1000,
    labels: {},
    kind: "worker",
    isEphemeral: true,
    tags: { run: "r-1" },
  });
  expect(episodes.get(id)).toMatchObject({ kind: "worker", isEphemeral: true, tags: { run: "r-1" } });
  expect(() => {
    seatd.database.query("UPDATE episodes SET seat_kind = 'invalid' WHERE id = ?").run(id);
  }).toThrow(CHECK_FAILED);
  expect(() => {
    seatd.database.query("UPDATE episodes SET is_ephemeral = 2 WHERE id = ?").run(id);
  }).toThrow(CHECK_FAILED);
});
