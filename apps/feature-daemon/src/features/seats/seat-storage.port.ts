/**
 * The one transaction the seat service's durable writes share. An episode's row with its labels, or
 * its stamp, and the journal lines that describe it land together or not at all, and startup recovery
 * stamps every open episode in one (08-repositories-and-storage.md, "Journal record kinds" and
 * "Recovery at startup"). The episodes and the journal share one store, so one transaction holds them. A rename
 * of a running seat and its journal line, and a fold with the declaration it moves, land the same way
 * (33-session-names.md section 5).
 */
export interface SeatStorage {
  /**
   * Runs `run` as one transaction: its writes commit with it, and a throw undoes them all and reaches the caller.
   * Called inside another, it is a savepoint of it, and its throw undoes only its own writes when the error is the
   * code's own or a refused statement. A failing disk is not: SQLite may end the whole enclosing transaction on
   * SQLITE_FULL, SQLITE_IOERR, SQLITE_BUSY or SQLITE_NOMEM, and then nothing of it commits. So a nested call's throw
   * is never swallowed by a caller that goes on writing in the enclosing one (`isInTransaction`).
   */
  transaction<Outcome>(run: () => Outcome): Outcome;
  /** Whether a transaction is open now, so a call made inside one is nested. */
  isInTransaction(): boolean;
}
