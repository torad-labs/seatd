import { Database } from "bun:sqlite";

type Cells = Record<string, string | number | null>;

/** What a test reads of a `seatd.db` a daemon wrote: the schema version it reached and one table's columns. */
interface SchemaProbe {
  readonly version: number;
  readonly columns: readonly string[];
}

/**
 * Reads `seatd.db` at `path` without changing it, as a test checks the schema a daemon left there. It opens
 * the file read-only, since the daemon that wrote it may still hold it.
 */
export function probeSchema(path: string, table: string): SchemaProbe {
  const database = new Database(path, { readonly: true });
  try {
    const schema = database
      .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
      .get();
    const columns = database
      .query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)")
      .all(table)
      .map((column) => column.name);
    return { version: schema?.version ?? 0, columns };
  } finally {
    database.close();
  }
}

/** Inspect the sidecar directly: decoding an available environment would hide its cleared columns. */
export function probeAttemptStorage(path: string): {
  readonly tables: readonly string[];
  readonly rows: readonly Cells[];
} {
  using database = new Database(path, { readonly: true, strict: true });
  const tables = database
    .query<{ name: string }, []>("SELECT name FROM sqlite_schema WHERE type = 'table'")
    .all()
    .map((table) => table.name);
  const rows = database.query<Cells, []>("SELECT * FROM environments").all();
  return { tables, rows };
}
