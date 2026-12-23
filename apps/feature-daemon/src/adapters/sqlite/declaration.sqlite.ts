import type { Database } from "bun:sqlite";
import type { DeclarationRepository } from "#features/declarations/declaration.repository.ts";
import type {
  DeclarationMark,
  DeclarationRead,
  StoredDeclaration,
} from "#features/declarations/declaration.types.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { parseSeatGroup, type SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { storableLaunchEnv } from "#kernel/seatd-authority-env.ts";
import { parseWorkLabel, type WorkLabel } from "#kernel/work-label.ts";
import { readSeatName } from "./row-values.policy.ts";

interface DeclarationRow {
  readonly seat: string;
  readonly provider: string;
  readonly workDir: string;
  readonly model: string | null;
  readonly effort: string;
  readonly extraArgs: string;
  readonly env: string | null;
  readonly seatGroup: string | null;
  readonly workLabel: string | null;
  readonly harnessSessionId: string | null;
  readonly endpoint: string | null;
  readonly declaredAt: number;
  readonly updatedAt: number;
}

function isStringArray(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.every((element) => typeof element === "string");
}

/** The `extra_args` cell as a string array, or why it is not one. Never the cell's content. */
function parseExtraArgs(cell: string): Result<readonly string[], string> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cell);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return err("extra_args is not valid JSON");
    }
    throw error;
  }
  if (!isStringArray(parsed)) {
    return err("extra_args is not an array of strings");
  }
  return ok(parsed);
}

function parseEnv(cell: string | null): Result<Readonly<Record<string, string>> | undefined, string> {
  if (cell === null) {
    return ok(undefined);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(cell);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return err("env is not valid JSON");
    }
    throw error;
  }
  if (
    typeof parsed !== "object" ||
    parsed === null ||
    Array.isArray(parsed) ||
    Object.values(parsed).some((value) => typeof value !== "string")
  ) {
    return err("env is not an object of strings");
  }
  return ok(Object.fromEntries(Object.entries(parsed)));
}

/** The `seat_group` cell as a group, or why it is not one. */
function parseGroup(cell: string | null): Result<SeatGroup | undefined, string> {
  if (cell === null) {
    return ok(undefined);
  }
  const group = parseSeatGroup(cell);
  if (!group.ok) {
    return err("seat_group is not a group's name");
  }
  return ok(group.value);
}

/** The `work_label` cell as a work label, or why it is not one. */
function parseWork(cell: string | null): Result<WorkLabel | undefined, string> {
  if (cell === null) {
    return ok(undefined);
  }
  const work = parseWorkLabel(cell);
  if (!work.ok) {
    return err("work_label is not a work label");
  }
  return ok(work.value);
}

type DeclarationParams = [
  string,
  string,
  string,
  string | null,
  string,
  string,
  string | null,
  string | null,
  number,
  number,
  string | null,
  string | null,
  string | null,
];

/** The `env` cell a row is stored with: its environment without seatd's authority, or null for none of its own. */
function envCellOf(env: Readonly<Record<string, string>> | undefined): string | null {
  const storable = storableLaunchEnv(env);
  if (storable === undefined) {
    return null;
  }
  return JSON.stringify(storable);
}

function declarationParams(declaration: StoredDeclaration): DeclarationParams {
  const env = envCellOf(declaration.env);
  return [
    declaration.seat,
    declaration.provider,
    declaration.workDir,
    declaration.model ?? null,
    declaration.effort,
    JSON.stringify([...declaration.extraArgs]),
    declaration.harnessSessionId ?? null,
    declaration.endpoint ?? null,
    declaration.declaredAt,
    declaration.updatedAt,
    env,
    declaration.group ?? null,
    declaration.work ?? null,
  ];
}

/**
 * A damaged row is a failed read for its own seat. Nothing here substitutes a default: the cell
 * stays as stored, so the evidence survives until the operator removes or replaces the row.
 */
function rowToDeclaration(row: DeclarationRow): DeclarationRead {
  const seat = readSeatName(row.seat);
  const extraArgs = parseExtraArgs(row.extraArgs);
  if (!extraArgs.ok) {
    return err({ seat, reason: extraArgs.error });
  }
  const env = parseEnv(row.env);
  if (!env.ok) {
    return err({ seat, reason: env.error });
  }
  const group = parseGroup(row.seatGroup);
  if (!group.ok) {
    return err({ seat, reason: group.error });
  }
  const work = parseWork(row.workLabel);
  if (!work.ok) {
    return err({ seat, reason: work.error });
  }
  return ok({
    seat,
    provider: row.provider,
    workDir: row.workDir,
    model: row.model ?? undefined,
    effort: row.effort,
    extraArgs: extraArgs.value,
    env: env.value,
    group: group.value,
    work: work.value,
    harnessSessionId: row.harnessSessionId ?? undefined,
    endpoint: row.endpoint ?? undefined,
    declaredAt: row.declaredAt,
    updatedAt: row.updatedAt,
  });
}

/**
 * Rewrites, once, the `env` cell of every row an earlier daemon stored with seatd's authority in it, a caller's seat or
 * attach token among them, so no row keeps it at rest. Only that cell changes, and only in a row whose cell reads as an
 * environment: a damaged one stays as the operator will find it.
 */
function cleanStoredEnvs(database: Database): void {
  const rows = database
    .query<{ seat: string; env: string }, []>("SELECT seat, env FROM seat_declarations WHERE env IS NOT NULL")
    .all();
  const update = database.query<Record<string, never>, [string, string]>(
    "UPDATE seat_declarations SET env = ? WHERE seat = ?",
  );
  database.transaction(() => {
    for (const row of rows) {
      const env = parseEnv(row.env);
      // A cell already clean is left byte for byte as it is: only a row that held a dropped key is written.
      if (env.ok && env.value !== undefined) {
        const storable = storableLaunchEnv(env.value) ?? {};
        if (Object.keys(storable).length !== Object.keys(env.value).length) {
          update.run(JSON.stringify(storable), row.seat);
        }
      }
    }
  })();
}

/** Migration 3, seat declarations (§2.1). Appended to `SEATD_MIGRATIONS` by the lead. */
export const DECLARATIONS_MIGRATION_SQL = `
CREATE TABLE seat_declarations (
  seat               TEXT PRIMARY KEY,
  provider           TEXT NOT NULL,
  work_dir           TEXT NOT NULL,
  model              TEXT,
  effort             TEXT NOT NULL DEFAULT 'high',
  extra_args         TEXT NOT NULL DEFAULT '[]',
  harness_session_id TEXT,
  endpoint           TEXT,
  declared_at        INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
`;

/** Existing declarations retain their previous ambient environment until a caller supplies overrides. */
export const DECLARATION_ENV_MIGRATION_SQL = "ALTER TABLE seat_declarations ADD COLUMN env TEXT";

/**
 * The group a declared seat starts in (28-seat-groups.md). Existing declarations have none, so they start where they
 * always did. `group` alone is an SQL keyword, so the column is `seat_group`.
 */
export const DECLARATION_GROUP_MIGRATION_SQL = "ALTER TABLE seat_declarations ADD COLUMN seat_group TEXT";

/**
 * The work a declared seat is part of, which its list row and status show. Existing declarations have none, and a
 * build from before this migration refuses a store at its schema.
 */
export const DECLARATION_WORK_MIGRATION_SQL = "ALTER TABLE seat_declarations ADD COLUMN work_label TEXT";

/**
 * Declarations in `seatd.db`, table `seat_declarations` (§2.1). Every row is written without seatd's authority, and
 * the rows an earlier daemon wrote with it are cleaned when the repository is made, as the daemon opens its database.
 */
export function createDeclarationRepositorySqlite(options: {
  readonly database: Database;
}): DeclarationRepository {
  const { database } = options;
  cleanStoredEnvs(database);

  const selectOne = database.query<DeclarationRow, [string]>(
    "SELECT seat, provider, work_dir AS workDir, model, effort, extra_args AS extraArgs, env, seat_group AS seatGroup, work_label AS workLabel, harness_session_id AS harnessSessionId, endpoint, declared_at AS declaredAt, updated_at AS updatedAt FROM seat_declarations WHERE seat = ?",
  );
  const selectAll = database.query<DeclarationRow, []>(
    "SELECT seat, provider, work_dir AS workDir, model, effort, extra_args AS extraArgs, env, seat_group AS seatGroup, work_label AS workLabel, harness_session_id AS harnessSessionId, endpoint, declared_at AS declaredAt, updated_at AS updatedAt FROM seat_declarations ORDER BY rowid ASC",
  );
  const selectMarks = database.query<Pick<DeclarationRow, "seat" | "workDir" | "updatedAt">, []>(
    "SELECT seat, work_dir AS workDir, updated_at AS updatedAt FROM seat_declarations ORDER BY rowid ASC",
  );
  const selectExists = database.query<{ present: number }, [string]>(
    "SELECT 1 AS present FROM seat_declarations WHERE seat = ? LIMIT 1",
  );
  const upsert = database.query<Record<string, never>, DeclarationParams>(
    "INSERT INTO seat_declarations (seat, provider, work_dir, model, effort, extra_args, harness_session_id, endpoint, declared_at, updated_at, env, seat_group, work_label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(seat) DO UPDATE SET provider = excluded.provider, work_dir = excluded.work_dir, model = excluded.model, effort = excluded.effort, extra_args = excluded.extra_args, harness_session_id = excluded.harness_session_id, endpoint = excluded.endpoint, declared_at = excluded.declared_at, updated_at = excluded.updated_at, env = excluded.env, seat_group = excluded.seat_group, work_label = excluded.work_label",
  );
  const insertOnly = database.query<Record<string, never>, DeclarationParams>(
    "INSERT INTO seat_declarations (seat, provider, work_dir, model, effort, extra_args, harness_session_id, endpoint, declared_at, updated_at, env, seat_group, work_label) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(seat) DO NOTHING",
  );
  const del = database.query<Record<string, never>, [string]>("DELETE FROM seat_declarations WHERE seat = ?");
  // A throw from either statement rolls both back; inside a caller's transaction this is a savepoint of it.
  const moveRow = database.transaction((from: string, params: DeclarationParams): boolean => {
    if (insertOnly.run(...params).changes !== 1) {
      return false;
    }
    del.run(from);
    return true;
  });

  return {
    get: (seat: SeatName): DeclarationRead | undefined => {
      const row = selectOne.get(seat);
      if (row === null) {
        return undefined;
      }
      return rowToDeclaration(row);
    },
    list: (): readonly DeclarationRead[] => selectAll.all().map(rowToDeclaration),
    marks: (): readonly DeclarationMark[] =>
      selectMarks.all().map((row) => ({ ...row, seat: readSeatName(row.seat) })),
    put: (declaration: StoredDeclaration): void => {
      upsert.run(...declarationParams(declaration));
    },
    insertIfAbsent: (declaration: StoredDeclaration): boolean =>
      insertOnly.run(...declarationParams(declaration)).changes === 1,
    move: (from: SeatName, declaration: StoredDeclaration): boolean =>
      moveRow(from, declarationParams(declaration)),
    remove: (seat: SeatName): boolean => del.run(seat).changes === 1,
    has: (seat: SeatName): boolean => selectExists.get(seat) !== null,
  };
}
