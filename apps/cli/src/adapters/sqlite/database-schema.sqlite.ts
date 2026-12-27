import { Database } from "bun:sqlite";

/*
 * The schema a root's `seatd.db` is at, read without changing it, so `seatd upgrade` puts in place only a build whose
 * daemon can open the database (a daemon refuses one at a higher schema than its own).
 */

/** No database yet, the schema it is at, or why it could not be read. */
type DatabaseSchema =
  | { readonly kind: "absent" }
  | { readonly kind: "at"; readonly schema: number }
  | { readonly kind: "unreadable"; readonly reason: string };

/** Held only for finalizing a downgrade. A read-only WAL snapshot can predate an outstanding migration.
 * Reserve the writer without writing, through the journal decision. Close rolls back the empty transaction. */
class SchemaReservations implements Disposable {
  private readonly held = new Map<string, Database>();

  reserve(path: string, identity: string): Database {
    const current = this.held.get(identity);
    if (current !== undefined) {
      return current;
    }
    const connection = new Database(path, { readwrite: true, create: false });
    try {
      connection.run("PRAGMA busy_timeout = 0");
      connection.run("BEGIN IMMEDIATE");
    } catch (error: unknown) {
      connection.close();
      throw error;
    }
    this.held.set(identity, connection);
    return connection;
  }

  [Symbol.dispose](): void {
    for (const connection of this.held.values()) {
      connection.close();
    }
  }
}

/** Never create a database. A missing file and a file we cannot inspect are different answers. */
async function databaseSchemaAt(path: string, reservations?: SchemaReservations): Promise<DatabaseSchema> {
  let reader: Database | undefined;
  try {
    const file = await Bun.file(path).stat();
    let database: Database;
    if (reservations === undefined) {
      reader = new Database(path, { readonly: true });
      reader.run("PRAGMA busy_timeout = 5000");
      database = reader;
    } else {
      database = reservations.reserve(path, `${file.dev}:${file.ino}`);
    }
    const row = database
      .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
      .get();
    return { kind: "at", schema: row?.version ?? 0 };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { kind: "absent" };
    }
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }
    return { kind: "unreadable", reason };
  } finally {
    reader?.close();
  }
}

type LegacyWorkflowsState =
  | { readonly kind: "none" }
  | { readonly kind: "active"; readonly runs: readonly string[] }
  | { readonly kind: "unreadable"; readonly reason: string };

/**
 * Inspects an unfenced `workflows.sqlite` beside `seatd.db` for active v1 workflow runs.
 * Reports `"unreadable"` if the file exists but cannot be opened or queried.
 */
async function activeLegacyWorkflowsAt(workflowsPath: string): Promise<LegacyWorkflowsState> {
  let reader: Database | undefined;
  try {
    await Bun.file(workflowsPath).stat();
    reader = new Database(workflowsPath, { readonly: true });
    reader.run("PRAGMA busy_timeout = 5000");
    const hasFence =
      reader
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type='trigger' AND name='drain_old_admission'",
        )
        .get() !== null;
    if (hasFence) {
      return { kind: "none" };
    }
    const hasRuns =
      reader
        .query<{ name: string }, []>("SELECT name FROM sqlite_master WHERE type='table' AND name='runs'")
        .get() !== null;
    if (!hasRuns) {
      return { kind: "none" };
    }
    // Match the v1 drain's obligations. Even a completed run can still owe an effect or an answer.
    const graph = reader
      .query<{ name: string }, []>("SELECT name FROM pragma_table_info('runs') WHERE name='graph'")
      .get();
    let sql = "SELECT id FROM runs WHERE status = 'running' ORDER BY id";
    if (graph !== null) {
      sql = `SELECT id FROM runs WHERE status = 'running' OR json_extract(graph,'$.status') = 'running'
        OR EXISTS (SELECT 1 FROM json_each(runs.graph,'$.effects')
          WHERE json_extract(value,'$.cleanup') = 'required'
          OR COALESCE(json_extract(value,'$.state'),'') NOT IN ('settled','revoked'))
        OR EXISTS (SELECT 1 FROM json_each(runs.graph,'$.cases')
          WHERE COALESCE(json_extract(value,'$.answer'),'') IN ('',0)
          AND json_extract(value,'$.isWithdrawn') IS NOT 1)
        ORDER BY id`;
    }
    const runs = reader
      .query<{ id: string }, []>(sql)
      .all()
      .map((row) => row.id);
    if (runs.length === 0) {
      return { kind: "none" };
    }
    return { kind: "active", runs };
  } catch (error: unknown) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return { kind: "none" };
    }
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }
    return { kind: "unreadable", reason };
  } finally {
    reader?.close();
  }
}

export type { DatabaseSchema, LegacyWorkflowsState };
export { activeLegacyWorkflowsAt, databaseSchemaAt, SchemaReservations };
