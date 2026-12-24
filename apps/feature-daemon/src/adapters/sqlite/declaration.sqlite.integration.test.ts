import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { truncateSync } from "node:fs";
import { declarationFor } from "#features/declarations/_declaration-contract-fixtures.ts";
import { runDeclarationRepositoryContract } from "#features/declarations/declaration.repository.contract.ts";
import type { CorruptDeclaration, DeclarationRead } from "#features/declarations/declaration.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { ownDatabasePath, removeOwnDatabase } from "./_own-database-file.ts";
import { createDeclarationRepositorySqlite } from "./declaration.sqlite.ts";
import { DECLARATIONS_MIGRATION_SQL } from "./declaration-schema.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

// The sqlite contract needs the seat_declarations table, which lives in the
// declarations migration appended to SEATD_MIGRATIONS by the lead. Until that
// lands, we apply DECLARATIONS_MIGRATION_SQL manually on the in-memory database
// (wiringNeeds lists the migrations.ts append).

/** With an environment of this length in each, more than the 2 MB of a file that SQLite keeps in memory. */
const MORE_ROWS_THAN_SQLITE_KEEPS = 1000;
const ROW_CHARACTERS = 6000;

// Each test opens a database of its own, and they all stay open until the file's tests are done.
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

function openMemoryDatabase(): Database {
  return openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database;
}

function openDeclarationsDatabase(): Database {
  const database = openMemoryDatabase();
  // Apply declarations table if migrations.ts does not yet contain it.
  const hasDeclarations = SEATD_MIGRATIONS.some((sql) => sql.includes("seat_declarations"));
  if (!hasDeclarations) {
    database.run(DECLARATIONS_MIGRATION_SQL);
  }
  return database;
}

runDeclarationRepositoryContract("the SQLite declaration repository", () =>
  createDeclarationRepositorySqlite({ database: openDeclarationsDatabase() }),
);

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat: ${raw}`);
  }
  return parsed.value;
}

/** A row as an operator's hand edit of `seatd.db` could leave it. */
function insertRow(database: Database, seat: string, cell: string): void {
  database
    .query(
      "INSERT INTO seat_declarations (seat, provider, work_dir, effort, extra_args, declared_at, updated_at) VALUES (?, 'claude', '/work', 'high', ?, 1, 1)",
    )
    .run(seat, cell);
}

function failureOf(read: DeclarationRead | undefined): CorruptDeclaration {
  if (read === undefined || read.ok) {
    throw new Error("the read did not fail");
  }
  return read.error;
}

function extraArgsCell(database: Database, seat: string): string | undefined {
  const row = database
    .query<{ extraArgs: string }, [string]>(
      "SELECT extra_args AS extraArgs FROM seat_declarations WHERE seat = ?",
    )
    .get(seat);
  return row?.extraArgs;
}

describe("the SQLite declaration repository preserves damaged rows", () => {
  test("a malformed environment is a failed read without exposing its values", () => {
    const database = openDeclarationsDatabase();
    const repository = createDeclarationRepositorySqlite({ database });
    insertRow(database, "builder-a", "[]");
    database.query("UPDATE seat_declarations SET env = ? WHERE seat = ?").run('{"SECRET":7}', "builder-a");
    expect(failureOf(repository.get(seatNamed("builder-a")))).toEqual({
      seat: seatNamed("builder-a"),
      reason: "env is not an object of strings",
    });
    database.query("UPDATE seat_declarations SET env = ? WHERE seat = ?").run("{secret", "builder-a");
    expect(failureOf(repository.get(seatNamed("builder-a")))).toEqual({
      seat: seatNamed("builder-a"),
      reason: "env is not valid JSON",
    });
  });

  test("a mixed scan reports each bad argument cell like a direct lookup and leaves its neighbors intact", () => {
    const database = openDeclarationsDatabase();
    const repository = createDeclarationRepositorySqlite({ database });
    insertRow(database, "builder-a", '["--a"]');
    insertRow(database, "broken-json", "{not json");
    insertRow(database, "object", '{"a":"b"}');
    insertRow(database, "mixed-array", '["--ok", 7]');
    insertRow(database, "builder-c", '["--c"]');

    const invalidShape = "extra_args is not an array of strings";
    const listed = repository.list();
    expect(listed).toEqual([
      { ok: true, value: expect.objectContaining({ seat: "builder-a", extraArgs: ["--a"] }) },
      { ok: false, error: { seat: seatNamed("broken-json"), reason: "extra_args is not valid JSON" } },
      { ok: false, error: { seat: seatNamed("object"), reason: invalidShape } },
      { ok: false, error: { seat: seatNamed("mixed-array"), reason: invalidShape } },
      { ok: true, value: expect.objectContaining({ seat: "builder-c", extraArgs: ["--c"] }) },
    ]);
    const names = ["builder-a", "broken-json", "object", "mixed-array", "builder-c"];
    expect(names.map((name) => repository.get(seatNamed(name)))).toEqual([...listed]);
    expect(extraArgsCell(database, "broken-json")).toBe("{not json");
    expect(extraArgsCell(database, "object")).toBe('{"a":"b"}');
    expect(extraArgsCell(database, "mixed-array")).toBe('["--ok", 7]');
  });

  test("a damaged row is marked with its folder and last change, as the healthy rows around it are", () => {
    const database = openDeclarationsDatabase();
    const repository = createDeclarationRepositorySqlite({ database });
    insertRow(database, "builder-a", '["--a"]');
    insertRow(database, "builder-b", "{not json");

    expect(repository.marks()).toEqual([
      { seat: seatNamed("builder-a"), workDir: "/work", updatedAt: 1 },
      { seat: seatNamed("builder-b"), workDir: "/work", updatedAt: 1 },
    ]);
  });
});

describe("the marks of declarations nobody writes to", () => {
  test("are told without reading the file again, so a slow disk holds no one up who asks for them often", () => {
    const path = ownDatabasePath("marks");
    try {
      using seatd = openSeatdDatabase({ path });
      const repository = createDeclarationRepositorySqlite({ database: seatd.database });
      for (let row = 0; row < MORE_ROWS_THAN_SQLITE_KEEPS; row += 1) {
        repository.put(declarationFor(`builder-${row}`, { env: { filler: "x".repeat(ROW_CHARACTERS) } }));
      }
      const told = repository.marks();
      expect(told).toHaveLength(MORE_ROWS_THAN_SQLITE_KEEPS);
      truncateSync(path);
      truncateSync(`${path}-wal`);
      expect(() => repository.list()).toThrow();
      expect(repository.marks()).toEqual(told);
    } finally {
      removeOwnDatabase(path);
    }
  });

  test("are what they were once a write of them was rolled back", () => {
    const database = openDeclarationsDatabase();
    const repository = createDeclarationRepositorySqlite({ database });
    repository.put(declarationFor("builder-a", { workDir: "/a" }));
    const told = repository.marks();
    const failing = database.transaction(() => {
      repository.put(declarationFor("builder-b", { workDir: "/b" }));
      throw new Error("the caller's own");
    });
    expect(failing).toThrow("the caller's own");
    expect(repository.marks()).toEqual(told);
  });
});

describe("create-only declarations", () => {
  test("a damaged row remains occupied until explicitly removed, and its neighbors outlive it", () => {
    const database = openDeclarationsDatabase();
    const repository = createDeclarationRepositorySqlite({ database });
    insertRow(database, "before", '["--before"]');
    insertRow(database, "builder-a", "{not json");
    insertRow(database, "after", '["--after"]');

    const inserted = repository.insertIfAbsent({
      seat: seatNamed("builder-a"),
      provider: "codex",
      workDir: "/replacement",
      model: undefined,
      effort: "high",
      extraArgs: ["--replacement"],
      harnessSessionId: undefined,
      endpoint: undefined,
      declaredAt: 2,
      updatedAt: 2,
    });

    expect(inserted).toBe(false);
    expect(extraArgsCell(database, "builder-a")).toBe("{not json");
    expect(failureOf(repository.get(seatNamed("builder-a"))).reason).toBe("extra_args is not valid JSON");
    expect(repository.remove(seatNamed("builder-a"))).toBe(true);
    expect(repository.get(seatNamed("builder-a"))).toBeUndefined();
    expect(repository.list()).toMatchObject([
      { ok: true, value: { seat: "before", extraArgs: ["--before"] } },
      { ok: true, value: { seat: "after", extraArgs: ["--after"] } },
    ]);
  });
});
