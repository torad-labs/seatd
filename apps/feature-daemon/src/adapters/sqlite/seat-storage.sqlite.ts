import type { Database } from "bun:sqlite";
import type { SeatStorage } from "#features/seats/seat-storage.port.ts";

/**
 * The seat service's one transaction over `seatd.db`: an episode's row or stamp and the journal
 * lines that describe it are written in the same transaction (08-repositories-and-storage.md,
 * "Journal record kinds"). A SQLite transaction belongs to its connection, so every repository built
 * over this same `database`, the episodes and the journal among them, commits with
 * `run` or is undone with it. A nested call becomes a savepoint, so an inner throw undoes only the
 * inner writes, unless SQLite ended the whole transaction on a failing disk (SQLITE_FULL, SQLITE_IOERR,
 * SQLITE_BUSY, SQLITE_NOMEM): then the throw still reaches the caller, and nothing of the enclosing
 * transaction commits.
 */
export function createSeatStorageSqlite(options: { readonly database: Database }): SeatStorage {
  const { database } = options;
  return {
    transaction: <T>(run: () => T): T => database.transaction(run)(),
    isInTransaction: (): boolean => database.inTransaction,
  };
}
