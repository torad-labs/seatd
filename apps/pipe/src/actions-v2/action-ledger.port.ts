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

export type { ActionLedger, Journal, Snapshot };
