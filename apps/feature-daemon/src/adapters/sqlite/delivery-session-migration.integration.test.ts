import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { parseSeatId } from "#kernel/seat-id.ts";
import { createDeliveryRepositorySqlite } from "./delivery.sqlite.ts";
import { DELIVERY_SESSION_MIGRATION_SQL } from "./delivery-schema.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";

/*
 * The upgrade that gives each message the session it was sent to (32-pipe-seats.md): a row still queued when seatd
 * is upgraded takes the session it was pinned to, or else the one its seat ran when the row was enqueued, so a turn
 * that would have reached that session still does, and one sent before the session that runs now still never
 * reaches it.
 */

/** A wall clock stepped back before the launch, as a row pinned to the desk's process was sent. */
const STEPPED_BACK_AT = 500;
const LAUNCHED_AT = 1000;
const SENT_AT = 2000;
const RELAUNCHED_AT = 5000;
const DESK_PID = 7100;
const WORKER_PID = 7200;
const WORKER_NEXT_PID = 7300;
/** The episodes' row ids, in the order they opened. */
const DESK_LAUNCH = 1;
const DESK_AGAIN = 2;
const WORKER_FIRST = 3;
const WORKER_SECOND = 4;

/** A database at the schema before the migration, holding a pipe seat registered again and a seat launched twice. */
function previousSchema(): Database {
  const database = new Database(":memory:");
  database.run("PRAGMA foreign_keys = ON");
  const before = SEATD_MIGRATIONS.indexOf(DELIVERY_SESSION_MIGRATION_SQL);
  for (const migration of SEATD_MIGRATIONS.slice(0, before)) {
    database.run(migration);
  }
  database.run("INSERT INTO daemon_runs (id, pid, started_at) VALUES (1, 100, 0)");
  const episode = database.query(
    "INSERT INTO episodes (id, daemon_run_id, seat, provider, pid, started_at, end_reason, pipe_origin) VALUES (?, 1, ?, '/bin/claude', ?, ?, ?, ?)",
  );
  // desk: launched, then registered again with the next daemon, which dates it by its launch.
  episode.run(DESK_LAUNCH, "desk", DESK_PID, LAUNCHED_AT, "fault_truncated", null);
  episode.run(DESK_AGAIN, "desk", DESK_PID, LAUNCHED_AT, null, DESK_LAUNCH);
  // worker: its first process ended, and a second began after the row was sent.
  episode.run(WORKER_FIRST, "worker", WORKER_PID, LAUNCHED_AT, "natural", null);
  episode.run(WORKER_SECOND, "worker", WORKER_NEXT_PID, RELAUNCHED_AT, null, null);
  const row = database.query(
    "INSERT INTO message_outbox (message_id, sender, recipient, text, normalized_hash, state, enqueued_at, updated_at, delivery) VALUES (?, 'host', ?, 'host: hi', 'host: hi', ?, ?, ?, 'terminal')",
  );
  row.run("to-desk", "desk", "queued", SENT_AT, SENT_AT);
  row.run("to-worker", "worker", "queued", SENT_AT, SENT_AT);
  row.run("settled", "desk", "confirmed", SENT_AT, SENT_AT);
  database
    .query(
      "INSERT INTO message_outbox (message_id, sender, recipient, recipient_episode, text, normalized_hash, state, enqueued_at, updated_at, delivery) VALUES ('pinned', 'host', 'desk', ?, 'host: hi', 'host: hi', 'queued', ?, ?, 'terminal')",
    )
    .run(DESK_AGAIN, STEPPED_BACK_AT, STEPPED_BACK_AT);
  // Rows an earlier daemon left `actuating`: two held for a modal or an inbox, which the next daemon drives again,
  // pinned and not, and one left between its intent and its outcome, which it settles and never offers.
  const left = database.query(
    "INSERT INTO message_outbox (message_id, sender, recipient, recipient_episode, text, normalized_hash, state, enqueued_at, updated_at, held_at, delivery) VALUES (?, 'host', 'desk', ?, 'host: hi', 'host: hi', 'actuating', ?, ?, ?, 'channel')",
  );
  left.run("held-pinned", DESK_AGAIN, STEPPED_BACK_AT, SENT_AT, SENT_AT);
  left.run("held", null, SENT_AT, SENT_AT, SENT_AT);
  left.run("interrupted", null, SENT_AT, SENT_AT, null);
  return database;
}

/** Applies the session migration and every migration appended after it, so the current repository can read it. */
function upgrade(database: Database): void {
  const at = SEATD_MIGRATIONS.indexOf(DELIVERY_SESSION_MIGRATION_SQL);
  for (const sql of SEATD_MIGRATIONS.slice(at)) {
    database.run(sql);
  }
}

test("a row queued at the upgrade takes the session its seat ran when it was sent, and a settled row takes none", () => {
  using database = previousSchema();
  upgrade(database);
  const repository = createDeliveryRepositorySqlite({ database });
  expect(repository.get("to-desk")?.recipientSession).toBe(parseSeatId("seat_1"));
  expect(repository.get("to-worker")?.recipientSession).toBe(parseSeatId("seat_3"));
  expect(repository.get("settled")?.recipientSession).toBeUndefined();
});

test("a row pinned to a process at the upgrade takes that process's session, whatever the clock read as it was sent", () => {
  using database = previousSchema();
  upgrade(database);
  const repository = createDeliveryRepositorySqlite({ database });
  expect(repository.get("pinned")?.recipientSession).toBe(parseSeatId("seat_1"));
});

test("a row held at the upgrade, which the next daemon drives again, takes its session as a queued row does", () => {
  using database = previousSchema();
  upgrade(database);
  const repository = createDeliveryRepositorySqlite({ database });
  expect(repository.get("held-pinned")?.recipientSession).toBe(parseSeatId("seat_1"));
  expect(repository.get("held")?.recipientSession).toBe(parseSeatId("seat_1"));
  expect(repository.get("interrupted")?.recipientSession).toBeUndefined();
});
