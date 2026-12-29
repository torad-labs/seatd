import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { migrate } from "./_older-schema.ts";
import { withOwnDatabase } from "./_own-database-file.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

/** Migration 21 is the turn inbox's, so a store from before it is at 20. */
const BEFORE_TURN_INBOX = 20;
const TURN_INBOX_VERSION: number = BEFORE_TURN_INBOX + 1;
/** The outbox rows the schema-20 store holds, and the row id of the one episode it holds, its seat's. */
const OUTBOX_ROWS = 3;
const SEAT_EPISODE: number = 1;

type Cells = Record<string, string | number | null>;

interface Untouched {
  readonly schema: readonly Cells[];
  readonly rows: Readonly<Record<string, readonly Cells[]>>;
}

/** Rows in every table a daemon at schema 20 writes and migration 21 does not touch. */
function writeRowsOfSchema20(older: Database): void {
  older.run(
    "INSERT INTO daemon_runs (pid, started_at, ended_at, end_kind) VALUES (4242, 1000, 1900, 'graceful')",
  );
  older.run(
    "INSERT INTO episodes (daemon_run_id, seat, label, provider, pid, started_at) VALUES (1, 'lab-1', 'ep-1', '/usr/bin/claude', 111, 1000)",
  );
  older.run(
    "INSERT INTO journal (at, kind, seat, episode_id, body) VALUES (1200, 'attach_write', 'lab-1', 1, '{}')",
  );
  older.run(
    "INSERT INTO seat_declarations (seat, provider, work_dir, declared_at, updated_at) VALUES ('lab-1', '/usr/bin/claude', '/tmp', 1000, 1000)",
  );
  older.run("INSERT INTO seat_names (seat, name, episode_id) VALUES ('lab-1', 'lab-renamed', 1)");
  older.run(`
    INSERT INTO message_outbox
      (message_id, sender, recipient, text, normalized_hash, idempotency_key, state, enqueued_at, updated_at, delivery, failure_reason)
    VALUES
      ('out-1', 'the-lead', 'lab-1', 'the-lead: ship it', 'the-lead: ship it', 'k-1', 'confirmed', 1100, 1300, 'terminal', NULL),
      ('out-2', 'host', 'lab-1', 'deploy', 'deploy', NULL, 'queued', 1400, 1400, 'channel', NULL),
      ('out-3', 'lab-2', 'lab-1', 'lab-2: hi', 'lab-2: hi', 'k-3', 'failed', 1500, 1600, 'terminal', 'seat-gone')
  `);
}

/** A seatd.db as a seatd at schema 20 left it, built by this build's first twenty migrations. */
function writeSchema20Database(path: string): void {
  const older = new Database(path, { create: true, strict: true });
  try {
    older.run("PRAGMA journal_mode = WAL");
    older.run("PRAGMA foreign_keys = ON");
    older.transaction(() => {
      migrate(older, { to: BEFORE_TURN_INBOX });
      writeRowsOfSchema20(older);
    })();
  } finally {
    older.close();
  }
}

/**
 * Every object of the schema but migration 21's, and every row of every other table in rowid order.
 * `sqlite_sequence` is left out too: SQLite makes it for the first AUTOINCREMENT table, which `turn_inbox` is.
 */
function everythingButTheTurnInbox(database: Database): Untouched {
  const schema = database
    .query<Cells, []>(
      "SELECT type, name, tbl_name AS tableName, sql FROM sqlite_master WHERE tbl_name NOT IN ('turn_inbox', 'sqlite_sequence') ORDER BY type, name",
    )
    .all();
  const rows: Record<string, readonly Cells[]> = {};
  for (const object of schema.filter((entry) => entry.type === "table")) {
    const table = String(object.name);
    rows[table] = database.query<Cells, []>(`SELECT * FROM "${table}" ORDER BY rowid`).all();
  }
  return { schema, rows };
}

function untouchedIn(path: string): Untouched {
  const reader = new Database(path, { readonly: true, strict: true });
  try {
    return everythingButTheTurnInbox(reader);
  } finally {
    reader.close();
  }
}

/** The session migration 27 gives an outbox row: its seat's one episode for a row still queued, none for the rest. */
function sessionGiven(row: Cells): number | null {
  if (row.state === "queued") {
    return SEAT_EPISODE;
  }
  return null;
}

function versionOf(database: Database): number | undefined {
  return database
    .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
    .get()?.version;
}

test("migration 21 opens a store at schema 20 with an empty turn inbox, and every other row and object as it was", () => {
  withOwnDatabase("sqlite-turn-inbox-migration", (path) => {
    writeSchema20Database(path);
    const before = untouchedIn(path);
    const outbox = before.rows.message_outbox ?? [];
    expect(outbox).toHaveLength(OUTBOX_ROWS);
    expect(before.schema.some((object) => object.name === "turn_inbox")).toBe(false);

    const previous = new Database(path, { strict: true });
    try {
      migrate(previous, { from: BEFORE_TURN_INBOX, to: TURN_INBOX_VERSION });
      expect(everythingButTheTurnInbox(previous)).toEqual(before);
      expect(previous.query<Cells, []>("SELECT * FROM turn_inbox").all()).toEqual([]);
    } finally {
      previous.close();
    }
    using migrated = openSeatdDatabase({ path });
    expect(versionOf(migrated.database)).toBe(SEATD_MIGRATIONS.length);
    const defaults = Object.fromEntries([
      ["recipient_episode", null],
      ["episode_key", null],
      ["named_key", null],
      ["managed", 0],
      ["failure_kind", null],
    ]);
    // Migration 22 marks each caller key schema 21 wrote as old, since it may be a pinned send's (out-1, out-3).
    // Migration 27 gives a row still queued the session its seat ran when it was sent: episode 1 (out-2).
    expect(migrated.database.query<Cells, []>("SELECT * FROM message_outbox ORDER BY rowid").all()).toEqual(
      outbox.map((row) => ({
        ...row,
        ...defaults,
        ...Object.fromEntries([["legacy_key", Number(row.idempotency_key !== null)]]),
        ...Object.fromEntries([["recipient_session", sessionGiven(row)]]),
      })),
    );
  });
});
