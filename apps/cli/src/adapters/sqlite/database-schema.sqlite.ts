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

/** The schema of the database at `path`, read-only. */
async function databaseSchemaAt(path: string): Promise<DatabaseSchema> {
  if (!(await Bun.file(path).exists())) {
    return { kind: "absent" };
  }
  let database: Database | undefined;
  try {
    database = new Database(path, { readonly: true });
    // A running daemon may be writing; a read waits for it a moment rather than failing at once.
    database.run("PRAGMA busy_timeout = 5000");
    const row = database
      .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
      .get();
    return { kind: "at", schema: row?.version ?? 0 };
  } catch (error: unknown) {
    let reason = String(error);
    if (error instanceof Error) {
      reason = error.message;
    }
    return { kind: "unreadable", reason };
  } finally {
    database?.close();
  }
}

export type { DatabaseSchema };
export { databaseSchemaAt };
