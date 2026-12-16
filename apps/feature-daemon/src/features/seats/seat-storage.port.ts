/**
 * The one transaction the seat service's durable writes share. An episode's row with its labels, or
 * its stamp, and the journal lines that describe it land together or not at all, and startup recovery
 * stamps every open episode in one (08-repositories-and-storage.md, "Journal record kinds" and
 * "Recovery at startup"). The episodes and the journal share one store, so one transaction holds them. A rename
 * of a running seat and its journal line, and a fold with the declaration it moves, land the same way
 * (33-session-names.md section 5).
 */
export interface SeatStorage {
  /** Runs `run` as one transaction: its writes commit with it, and a throw undoes them all and reaches the caller. */
  transaction<Outcome>(run: () => Outcome): Outcome;
}
