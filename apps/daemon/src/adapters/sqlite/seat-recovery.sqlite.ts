import type { Database } from "bun:sqlite";
import type { SeatRecoveryRepository } from "#features/daemon/seat-recovery.repository.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createRecoveryScopesSqlite } from "./recovery-scopes.sqlite.ts";
import { readSeatName } from "./row-values.policy.ts";
import { createRecoveryCommands } from "./seat-recovery-commands.sqlite.ts";

function cancellationOf(cancellation: number | undefined): number | undefined {
  if (cancellation === 0) {
    return undefined;
  }
  return cancellation;
}

export function createSeatRecoveryRepositorySqlite(database: Database): SeatRecoveryRepository {
  const scopes = createRecoveryScopesSqlite(database);
  const insert = database.query("INSERT OR IGNORE INTO pending_recovery (seat) VALUES (?)");
  const select = database.query<{ seat: string }, []>(
    "SELECT seat FROM pending_recovery WHERE cancelled = 0 ORDER BY rowid",
  );
  const attemptCancelled = database.query<{ seat: string }, [string, string]>(
    "SELECT seat FROM pending_recovery WHERE seat = ? AND attempt = ? AND cancelled > 0",
  );
  const attemptPending = database.query<{ seat: string }, [string, string]>(
    "SELECT seat FROM pending_recovery WHERE seat = ? AND attempt = ? AND cancelled = 0",
  );
  const cancelled = database.query<{ cancelled: number }, [string]>(
    "SELECT cancelled FROM pending_recovery WHERE seat = ?",
  );
  const allow = database.query(
    "DELETE FROM pending_recovery WHERE seat = ? AND cancelled = ? AND cancelled > 0",
  );
  const enqueue = database.transaction((seats: readonly SeatName[]): void => {
    for (const seat of seats) {
      insert.run(seat);
    }
  });
  return {
    ...createRecoveryCommands({ database, scopes }),
    enqueue,
    list: (): readonly SeatName[] => select.all().map((row) => readSeatName(row.seat)),
    cancellationOf: (seat: SeatName): number | undefined => cancellationOf(cancelled.get(seat)?.cancelled),
    isAttemptCancelled: (seat: SeatName, attempt: string): boolean =>
      attemptCancelled.get(seat, attempt) !== null,
    isAttemptPending: (seat: SeatName, attempt: string): boolean =>
      attemptPending.get(seat, attempt) !== null,
    listCancelledScopes: scopes.list,
    scopeCleaned: scopes.cleaned,
    allow: (seat: SeatName, cancellation: number): void => {
      allow.run(seat, cancellation);
    },
  };
}

/** Migration 10: asynchronous restoration survives launch failures and crashes in the new boot. */
export const PENDING_RECOVERY_MIGRATION_SQL = `
  CREATE TABLE pending_recovery (seat TEXT PRIMARY KEY, cancelled INTEGER NOT NULL DEFAULT 0);
  `;

/** Migration 11: a cancelled automatic launch remains identifiable through holder adoption after a crash. */
export const RECOVERY_ATTEMPT_MIGRATION_SQL = `
  ALTER TABLE pending_recovery ADD COLUMN attempt TEXT;
  `;
