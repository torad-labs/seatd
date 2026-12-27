import type { Database } from "bun:sqlite";
import type { RecoveryScope } from "#features/daemon/seat-recovery.repository.ts";
import { parseScopeName } from "#kernel/scope-name.ts";
import { readSeatName } from "./row-values.policy.ts";

interface ScopeRow {
  readonly seat: string;
  readonly attempt: string;
  readonly scope: string;
}

function scopeOf(row: ScopeRow): RecoveryScope {
  const scope = parseScopeName(row.scope);
  if (!scope.ok) {
    throw new Error("the recovery scope is not a valid scope name");
  }
  return { seat: readSeatName(row.seat), attempt: row.attempt, scope: scope.value };
}

export interface RecoveryScopesSqlite {
  record(launch: RecoveryScope & { readonly isCancelled: boolean }): void;
  cancel(attempt: string | null | undefined): void;
  discard(attempt: string | null | undefined): void;
  list(): readonly RecoveryScope[];
  cleaned(attempt: string): void;
}

export function createRecoveryScopesSqlite(database: Database): RecoveryScopesSqlite {
  const insert = database.query(
    "INSERT INTO recovery_scopes (attempt, seat, scope, cancelled) VALUES (?, ?, ?, ?)",
  );
  const cancel = database.query("UPDATE recovery_scopes SET cancelled = 1 WHERE attempt = ?");
  const discard = database.query("DELETE FROM recovery_scopes WHERE attempt = ? AND cancelled = 0");
  const select = database.query<ScopeRow, []>(
    "SELECT seat, attempt, scope FROM recovery_scopes WHERE cancelled = 1 ORDER BY rowid",
  );
  const cleaned = database.query("DELETE FROM recovery_scopes WHERE attempt = ? AND cancelled = 1");
  return {
    record: (launch: RecoveryScope & { readonly isCancelled: boolean }): void => {
      insert.run(launch.attempt, launch.seat, launch.scope, Number(launch.isCancelled));
    },
    cancel: (attempt: string | null | undefined): void => {
      cancel.run(attempt ?? null);
    },
    discard: (attempt: string | null | undefined): void => {
      discard.run(attempt ?? null);
    },
    list: (): readonly RecoveryScope[] => select.all().map(scopeOf),
    cleaned: (attempt: string): void => {
      cleaned.run(attempt);
    },
  };
}

/** Migration 12: cancelled scopes remain actionable after their leader and holder terminal are gone. */
export const RECOVERY_SCOPES_MIGRATION_SQL = `
  CREATE TABLE recovery_scopes (
    attempt TEXT PRIMARY KEY,
    seat TEXT NOT NULL,
    scope TEXT NOT NULL,
    cancelled INTEGER NOT NULL DEFAULT 0
  );
  `;
