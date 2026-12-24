import { Database } from "bun:sqlite";
import { LONGEST_LOG_PAGES } from "./database-checkpoint-child.adapter.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";

function applyMigrations(database: Database): void {
  const versionRow = database
    .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
    .get();
  const applied = versionRow?.version ?? 0;
  // A file written by a newer seatd has tables this code does not know. Running on it would mix two
  // schemas, so it is refused; 08 is silent here.
  if (applied > SEATD_MIGRATIONS.length) {
    throw new Error(`seatd.db is at schema ${applied}, newer than this seatd's ${SEATD_MIGRATIONS.length}`);
  }
  if (applied === SEATD_MIGRATIONS.length) {
    return;
  }
  database.transaction(() => {
    for (const migration of SEATD_MIGRATIONS.slice(applied)) {
      database.run(migration);
    }
    // PRAGMA takes no bound parameters; the value is our own integer.
    database.run(`PRAGMA user_version = ${SEATD_MIGRATIONS.length}`);
  })();
}

/** An open `seatd.db`. Disposing it closes the database; the repositories made over it stop working. */
export interface SeatdDatabase extends Disposable {
  readonly database: Database;
}

/**
 * Opens `seatd.db`, or `:memory:` in tests, sets the pragmas of 08-repositories-and-storage.md and
 * applies every migration the file has not seen, in one transaction. The pragmas come first because
 * SQLite refuses to change the journal mode or foreign keys inside a transaction.
 */
export function openSeatdDatabase(options: { readonly path: string }): SeatdDatabase {
  const database = new Database(options.path, { create: true, strict: true });
  try {
    database.run("PRAGMA busy_timeout = 5000");
    // `:memory:` answers "memory" to WAL, which is what it can do; a file answers "wal".
    database.run("PRAGMA journal_mode = WAL");
    database.run("PRAGMA synchronous = NORMAL");
    // A process of its own copies this connection's log into the database (database-checkpoints.adapter.ts). A write here
    // does it only once the log is so long that that process lets it go on any disk.
    database.run(`PRAGMA wal_autocheckpoint = ${LONGEST_LOG_PAGES}`);
    // A log started again is cut to what it holds, so the file's length says when the next copy is due.
    database.run("PRAGMA journal_size_limit = 0");
    database.run("PRAGMA foreign_keys = ON");
    applyMigrations(database);
  } catch (error) {
    database.close();
    throw error;
  }
  let isDisposed = false;
  return {
    database,
    [Symbol.dispose]: (): void => {
      if (isDisposed) {
        return;
      }
      isDisposed = true;
      database.close();
    },
  };
}
