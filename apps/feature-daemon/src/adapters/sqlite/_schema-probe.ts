import { Database } from "bun:sqlite";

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
