import type { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { runDeclarationRepositoryContract } from "#features/declarations/declaration.repository.contract.ts";
import type { CorruptDeclaration, DeclarationRead } from "#features/declarations/declaration.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDeclarationRepositorySqlite, DECLARATIONS_MIGRATION_SQL } from "./declaration.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

// The sqlite contract needs the seat_declarations table, which lives in the
// declarations migration appended to SEATD_MIGRATIONS by the lead. Until that
// lands, we apply DECLARATIONS_MIGRATION_SQL manually on the in-memory database
// (wiringNeeds lists the migrations.ts append).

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

function seatOf(read: DeclarationRead): SeatName {
  if (read.ok) {
    return read.value.seat;
  }
  return read.error.seat;
}

function extraArgsCell(database: Database, seat: string): string | undefined {
  const row = database
    .query<{ extraArgs: string }, [string]>(
      "SELECT extra_args AS extraArgs FROM seat_declarations WHERE seat = ?",
    )
    .get(seat);
  return row?.extraArgs;
}

const DAMAGED_CELLS: readonly { readonly name: string; readonly cell: string; readonly reason: string }[] = [
  { name: "text that is not JSON", cell: "{not json", reason: "extra_args is not valid JSON" },
  { name: "a JSON object", cell: '{"a":"b"}', reason: "extra_args is not an array of strings" },
  { name: "an array holding a number", cell: '["--ok", 7]', reason: "extra_args is not an array of strings" },
];

describe("the SQLite declaration repository with a damaged extra_args cell", () => {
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

  for (const damaged of DAMAGED_CELLS) {
    test(`a cell of ${damaged.name} reads as a failed read for its seat and is left as stored`, () => {
      const database = openDeclarationsDatabase();
      const repository = createDeclarationRepositorySqlite({ database });
      insertRow(database, "builder-a", damaged.cell);

      const read = repository.get(seatNamed("builder-a"));
      const listed = repository.list();

      expect(read?.ok).toBe(false);
      const failure = failureOf(read);
      expect(failure.seat).toBe(seatNamed("builder-a"));
      expect(failure.reason).toBe(damaged.reason);
      expect(listed).toHaveLength(1);
      expect(listed[0]?.ok).toBe(false);
      expect(extraArgsCell(database, "builder-a")).toBe(damaged.cell);
    });
  }
});

describe("the SQLite declaration repository preserves damaged rows", () => {
  test("a damaged row does not hide the healthy rows around it", () => {
    const database = openDeclarationsDatabase();
    const repository = createDeclarationRepositorySqlite({ database });
    insertRow(database, "builder-a", '["--a"]');
    insertRow(database, "builder-b", "{not json");
    insertRow(database, "builder-c", '["--c"]');

    expect(repository.list().map(seatOf)).toEqual([
      seatNamed("builder-a"),
      seatNamed("builder-b"),
      seatNamed("builder-c"),
    ]);
    expect(repository.list().map((read) => read.ok)).toEqual([true, false, true]);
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

  test("a create-only insert treats a damaged row as occupied without replacing it", () => {
    const database = openDeclarationsDatabase();
    const repository = createDeclarationRepositorySqlite({ database });
    insertRow(database, "builder-a", "{not json");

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
  });

  test("removing a damaged row deletes it", () => {
    const database = openDeclarationsDatabase();
    const repository = createDeclarationRepositorySqlite({ database });
    insertRow(database, "builder-a", "{not json");
    expect(repository.remove(seatNamed("builder-a"))).toBe(true);
    expect(repository.get(seatNamed("builder-a"))).toBeUndefined();
  });
});
