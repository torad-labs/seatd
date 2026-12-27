import type { Ledger } from "./action-ledger.machine.ts";

// A writer commits against the revision it read. Losing the race must fail
// before returning a receipt or invoking the driver.
interface Snapshot<T> {
  readonly revision: number;
  readonly value: T;
}
interface Journal<T> {
  load(): Snapshot<T> | undefined;
  commit(revision: number, value: T): void;
}
type ActionLedger = Journal<Ledger>;

/**
 * A journal for a program that matters more than its record. A revision the disk does not take is kept in memory from
 * then on, so actions still reach the program. Losing the race is still a failure.
 */
function keptOnFailure<T>(journal: Journal<T>, failed: (error: Error) => void): Journal<T> {
  let unsaved: Snapshot<T> | undefined;
  return {
    load: (): Snapshot<T> | undefined => structuredClone(unsaved) ?? journal.load(),
    commit(revision: number, value: T): void {
      if (unsaved === undefined) {
        try {
          journal.commit(revision, value);
          return;
        } catch (error: unknown) {
          if (!(error instanceof Error && "code" in error)) {
            throw error;
          }
          failed(error);
        }
      }
      unsaved = { revision: revision + 1, value: structuredClone(value) };
    },
  };
}

export type { ActionLedger, Journal, Snapshot };
export { keptOnFailure };
