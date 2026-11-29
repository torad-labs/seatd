import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";

/** One automatic launch's scope, retained independently of later launches under the same seat name. */
export interface RecoveryScope {
  readonly seat: SeatName;
  readonly attempt: string;
  readonly scope: ScopeName;
}

/** Durable intent to restore a previously running seat, retained until success or explicit cancellation. */
export interface SeatRecoveryRepository {
  enqueue(seats: readonly SeatName[]): void;
  list(): readonly SeatName[];
  /** Acknowledges pending intent; an explicit cancellation remains a tombstone. */
  remove(seat: SeatName): void;
  /** Cancels existing intent, preventing an unchanged interrupted episode from being selected again. */
  cancel(seat: SeatName): void;
  /** The latest cancellation revision, or undefined when this seat is not cancelled. */
  cancellationOf(seat: SeatName): number | undefined;
  /** Binds an automatic launch to its durable intent before asynchronous admission. */
  beginAttempt(seat: SeatName, attempt: string): boolean;
  /** Whether this exact automatic launch was cancelled, including after a daemon crash. */
  isAttemptCancelled(seat: SeatName, attempt: string): boolean;
  /** Authority to launch must still exist after asynchronous admission has finished. */
  isAttemptPending(seat: SeatName, attempt: string): boolean;
  /** Records the scope before the holder can launch any process in it. */
  recordScope(seat: SeatName, attempt: string, options: { readonly scope: ScopeName }): boolean;
  listCancelledScopes(): readonly RecoveryScope[];
  /** Acknowledges only a scope confirmed stopped or gone. */
  scopeCleaned(attempt: string): void;
  /** A successful explicit start clears only the cancellation it observed before launching. */
  allow(seat: SeatName, cancellation: number): void;
}
