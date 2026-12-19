import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { openSeatdDatabase } from "./seatd-database.ts";
import { TURN_INBOX_MIGRATION_SQL } from "./turn-inbox.sqlite.ts";

/** Migration 21 is the turn inbox's (35-durable-turn-inbox.md section 3.1), so a store from before it is at 20. */
const BEFORE_TURN_INBOX = 20;
const TURN_INBOX_VERSION: number = BEFORE_TURN_INBOX + 1;
/** Each test owns a file of its own under this folder. */
const TEMPORARY_ROOT = "/tmp/sqlite-turn-inbox-migration";
/** The outbox rows the schema-20 store holds, and the row id of the one episode it holds, its seat's. */
const OUTBOX_ROWS = 3;
const SEAT_EPISODE: number = 1;

type Cells = Record<string, string | number | null>;

interface Untouched {
  readonly schema: readonly Cells[];
  readonly rows: Readonly<Record<string, readonly Cells[]>>;
}

interface ColumnFacts {
  readonly name: string;
  readonly type: string;
  readonly isNotNull: number;
  readonly pk: number;
}

interface IndexFacts {
  readonly name: string;
  readonly isUnique: number;
  readonly isPartial: number;
}

function withDatabaseFile(run: (path: string) => void): void {
  Bun.spawnSync(["mkdir", "-p", TEMPORARY_ROOT]);
  const path = `${TEMPORARY_ROOT}/seatd-${crypto.randomUUID()}.db`;
  try {
    run(path);
  } finally {
    Bun.spawnSync(["rm", "-f", path, `${path}-wal`, `${path}-shm`]);
  }
}

/** Rows in every table a daemon at schema 20 writes and migration 21 does not touch. */
function writeRowsOfSchema20(older: Database): void {
  older.run(
    "INSERT INTO daemon_runs (pid, started_at, ended_at, end_kind) VALUES (4242, 1000, 1900, 'graceful')",
  );
  older.run(
    "INSERT INTO episodes (daemon_run_id, seat, label, provider, pid, started_at) VALUES (1, 'eli-1', 'ep-1', '/usr/bin/claude', 111, 1000)",
  );
  older.run(
    "INSERT INTO journal (at, kind, seat, episode_id, body) VALUES (1200, 'attach_write', 'eli-1', 1, '{}')",
  );
  older.run(
    "INSERT INTO seat_declarations (seat, provider, work_dir, declared_at, updated_at) VALUES ('eli-1', '/usr/bin/claude', '/tmp', 1000, 1000)",
  );
  older.run("INSERT INTO seat_names (seat, name, episode_id) VALUES ('eli-1', 'eli-renamed', 1)");
  older.run(`
    INSERT INTO message_outbox
      (message_id, sender, recipient, text, normalized_hash, idempotency_key, state, enqueued_at, updated_at, delivery, failure_reason)
    VALUES
      ('out-1', 'the-lead', 'eli-1', 'the-lead: ship it', 'the-lead: ship it', 'k-1', 'confirmed', 1100, 1300, 'terminal', NULL),
      ('out-2', 'host', 'eli-1', 'deploy', 'deploy', NULL, 'queued', 1400, 1400, 'channel', NULL),
      ('out-3', 'eli-2', 'eli-1', 'eli-2: hi', 'eli-2: hi', 'k-3', 'failed', 1500, 1600, 'terminal', 'seat-gone')
  `);
}

/** A seatd.db as a seatd at schema 20 left it, built by this build's first twenty migrations. */
function writeSchema20Database(path: string): void {
  const older = new Database(path, { create: true, strict: true });
  try {
    older.run("PRAGMA journal_mode = WAL");
    older.run("PRAGMA foreign_keys = ON");
    older.transaction(() => {
      for (const migration of SEATD_MIGRATIONS.slice(0, BEFORE_TURN_INBOX)) {
        older.run(migration);
      }
      older.run(`PRAGMA user_version = ${BEFORE_TURN_INBOX}`);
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

function describeColumn(column: ColumnFacts): string {
  const facts = [column.name, column.type];
  if (column.isNotNull === 1) {
    facts.push("NOT NULL");
  }
  if (column.pk === 1) {
    facts.push("PK");
  }
  return facts.join(" ");
}

function columnsOfTurnInbox(database: Database): readonly string[] {
  return database
    .query<ColumnFacts, []>(
      "SELECT name, type, \"notnull\" AS isNotNull, pk FROM pragma_table_info('turn_inbox') ORDER BY cid",
    )
    .all()
    .map(describeColumn);
}

/** Each index of `turn_inbox`: its name, its columns, and whether it is unique and partial. */
function indexesOfTurnInbox(database: Database): readonly string[] {
  const indexes = database
    .query<IndexFacts, []>(
      "SELECT name, \"unique\" AS isUnique, partial AS isPartial FROM pragma_index_list('turn_inbox') ORDER BY name",
    )
    .all();
  const columnsQuery = database.query<{ name: string }, [string]>(
    "SELECT name FROM pragma_index_info(?) ORDER BY seqno",
  );
  return indexes.map((index) => {
    const columns = columnsQuery
      .all(index.name)
      .map((column) => column.name)
      .join(", ");
    return `${index.name} (${columns}) unique=${index.isUnique} partial=${index.isPartial}`;
  });
}

describe("migration 21, the turn inbox", () => {
  test("remains at index 20", () => {
    expect(SEATD_MIGRATIONS.indexOf(TURN_INBOX_MIGRATION_SQL)).toBe(BEFORE_TURN_INBOX);
  });

  test("opens a store at schema 20 at 21 with an empty turn inbox, and every other row and object as it was", () => {
    withDatabaseFile((path) => {
      writeSchema20Database(path);
      const before = untouchedIn(path);
      const outbox = before.rows.message_outbox ?? [];
      expect(outbox).toHaveLength(OUTBOX_ROWS);
      expect(before.schema.some((object) => object.name === "turn_inbox")).toBe(false);

      const previous = new Database(path, { strict: true });
      try {
        previous.run(TURN_INBOX_MIGRATION_SQL);
        previous.run(`PRAGMA user_version = ${TURN_INBOX_VERSION}`);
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
});

describe("migration 21's table", () => {
  test("an empty file opens with the turn inbox section 3.1 writes: its columns, its keys and its indexes", () => {
    withDatabaseFile((path) => {
      using seatd = openSeatdDatabase({ path });
      expect(versionOf(seatd.database)).toBe(SEATD_MIGRATIONS.length);
      expect(columnsOfTurnInbox(seatd.database)).toEqual([
        "seq INTEGER PK",
        "seat TEXT NOT NULL",
        "id TEXT NOT NULL",
        "message_id TEXT NOT NULL",
        "origin TEXT NOT NULL",
        "sender TEXT NOT NULL",
        "text TEXT NOT NULL",
        "item TEXT NOT NULL",
        "text_hash TEXT NOT NULL",
        "run INTEGER NOT NULL",
        "stage TEXT NOT NULL",
        "answers TEXT NOT NULL",
        "seam TEXT NOT NULL",
        "admitted_at INTEGER NOT NULL",
        "updated_at INTEGER NOT NULL",
        "final_at INTEGER",
      ]);
      expect(indexesOfTurnInbox(seatd.database)).toEqual([
        "sqlite_autoindex_turn_inbox_1 (message_id) unique=1 partial=0",
        "sqlite_autoindex_turn_inbox_2 (seat, id) unique=1 partial=0",
        "turn_inbox_open (seat, seq) unique=0 partial=1",
        "turn_inbox_over (final_at) unique=0 partial=1",
      ]);
    });
  });

  test("a current store is not migrated again: a second open applies nothing and its turn inbox rows stay", () => {
    withDatabaseFile((path) => {
      {
        using first = openSeatdDatabase({ path });
        first.database.run(
          "INSERT INTO turn_inbox (seat, id, message_id, origin, sender, text, item, text_hash, run, stage, answers, seam, admitted_at, updated_at) VALUES ('eli-1', 'k-1', 'm-1', 'socket', 'chat-app', 'hi', '{}', 'h', 900, 'waiting', '[]', '{}', 1000, 1000)",
        );
      }
      using reopened = openSeatdDatabase({ path });
      expect(versionOf(reopened.database)).toBe(SEATD_MIGRATIONS.length);
      expect(
        reopened.database
          .query<Cells, []>("SELECT seq, seat, id, message_id AS messageId FROM turn_inbox")
          .all(),
      ).toEqual([{ seq: 1, seat: "eli-1", id: "k-1", messageId: "m-1" }]);
    });
  });
});
