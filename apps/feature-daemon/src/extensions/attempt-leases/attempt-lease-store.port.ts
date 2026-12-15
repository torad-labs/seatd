import type { Environment } from "./attempt-lease.types.ts";

/** Synchronous, isolated snapshot. A throw discards all changes. No environment is ever deleted. */
export interface AttemptLeaseStore extends Disposable {
  transaction<T>(run: (rows: Map<string, Environment>) => T): T;
}
