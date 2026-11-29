import type { Database } from "bun:sqlite";
import type { SeatRecoveryRepository } from "#features/daemon/seat-recovery.repository.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { RecoveryScopesSqlite } from "./recovery-scopes.sqlite.ts";

type RecoveryCommands = Pick<SeatRecoveryRepository, "cancel" | "remove" | "beginAttempt" | "recordScope">;

export function createRecoveryCommands(options: {
  readonly database: Database;
  readonly scopes: RecoveryScopesSqlite;
}): RecoveryCommands {
  const { database, scopes } = options;
  const read = database.query<{ cancelled: number; attempt: string | null }, [string]>(
    "SELECT cancelled, attempt FROM pending_recovery WHERE seat = ?",
  );
  const cancel = database.query("UPDATE pending_recovery SET cancelled = cancelled + 1 WHERE seat = ?");
  const remove = database.query("DELETE FROM pending_recovery WHERE seat = ? AND cancelled = 0");
  const begin = database.query("UPDATE pending_recovery SET attempt = ? WHERE seat = ? AND cancelled = 0");
  return {
    cancel: database.transaction((seat: SeatName): void => {
      scopes.cancel(read.get(seat)?.attempt);
      cancel.run(seat);
    }),
    remove: database.transaction((seat: SeatName): void => {
      const row = read.get(seat);
      if (row?.cancelled === 0) {
        scopes.discard(row.attempt);
      }
      remove.run(seat);
    }),
    beginAttempt: database.transaction((seat: SeatName, attempt: string): boolean => {
      const row = read.get(seat);
      if (row?.cancelled !== 0) {
        return false;
      }
      scopes.cancel(row.attempt);
      return begin.run(attempt, seat).changes > 0;
    }),
    recordScope: database.transaction(
      (seat: SeatName, attempt: string, launch: { readonly scope: ScopeName }): boolean => {
        const row = read.get(seat);
        if (row?.attempt === attempt && row.cancelled === 0) {
          scopes.record({ seat, attempt, scope: launch.scope, isCancelled: false });
          return true;
        }
        return false;
      },
    ),
  };
}
