import { Database, SQLiteError } from "bun:sqlite";

/** A connection of its own to a database, which asks whether another process holds the lock that a write takes. */
interface WriteLock extends Disposable {
  isHeld(): boolean;
}

function watchWriteLock(path: string): WriteLock {
  // It waits for no lock: SQLite refuses it at once.
  const database = new Database(path);
  return {
    isHeld: (): boolean => {
      try {
        database.run("BEGIN IMMEDIATE");
      } catch (error) {
        if (error instanceof SQLiteError && error.code === "SQLITE_BUSY") {
          return true;
        }
        throw error;
      }
      database.run("ROLLBACK");
      return false;
    },
    [Symbol.dispose]: (): void => database.close(),
  };
}

export { type WriteLock, watchWriteLock };
