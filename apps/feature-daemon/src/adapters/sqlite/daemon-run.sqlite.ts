import type { Database } from "bun:sqlite";
import type { DaemonRun, DaemonRunId, DaemonRunRepository } from "#features/daemon/daemon-run.repository.ts";
import { mintDaemonRunId } from "./row-values.policy.ts";

interface DaemonRunRow {
  readonly id: number;
  readonly pid: number;
  readonly bootId: string | null;
  readonly startedAt: number;
  readonly endedAt: number | null;
  readonly userManagerStopAt: number | null;
}

/** The daemon's run markers in `seatd.db`, table `daemon_runs` (08-repositories-and-storage.md). */
export function createDaemonRunRepositorySqlite(options: {
  readonly database: Database;
}): DaemonRunRepository {
  const { database } = options;
  const insertRun = database.query<Record<string, never>, [number, number, string | null]>(
    "INSERT INTO daemon_runs (pid, started_at, boot_id) VALUES (?, ?, ?)",
  );
  const endRun = database.query<Record<string, never>, [number, number]>(
    "UPDATE daemon_runs SET ended_at = ?, end_kind = 'graceful' WHERE id = ? AND ended_at IS NULL",
  );
  const recordStop = database.query<Record<string, never>, [number, number]>(
    "UPDATE daemon_runs SET user_manager_stop_at = ? WHERE id = ? AND user_manager_stop_at IS NULL",
  );
  const selectRun = database.query<{ id: number }, [number]>("SELECT id FROM daemon_runs WHERE id = ?");
  const selectPrevious = database.query<DaemonRunRow, []>(
    "SELECT id, pid, boot_id AS bootId, started_at AS startedAt, ended_at AS endedAt, user_manager_stop_at AS userManagerStopAt " +
      "FROM daemon_runs ORDER BY id DESC LIMIT 1",
  );
  /** A write that changed no row kept the run's first value, unless the id is unknown, which the memory adapter reports as a bug. */
  const checkKnown = (id: DaemonRunId, changes: number): void => {
    if (changes === 0 && selectRun.get(id) === null) {
      throw new Error(`no daemon run ${id}`);
    }
  };

  return {
    start: (
      at: number,
      pid: number,
      runOptions: { readonly bootId?: string | undefined } = {},
    ): DaemonRunId => mintDaemonRunId(insertRun.run(pid, at, runOptions.bootId ?? null).lastInsertRowid),
    endGracefully: (id: DaemonRunId, at: number): void => {
      checkKnown(id, endRun.run(at, id).changes);
    },
    recordUserManagerStop: (id: DaemonRunId, at: number): void => {
      checkKnown(id, recordStop.run(at, id).changes);
    },
    previous: (): DaemonRun | undefined => {
      const row = selectPrevious.get();
      if (row === null) {
        return undefined;
      }
      return {
        id: mintDaemonRunId(row.id),
        pid: row.pid,
        bootId: row.bootId ?? undefined,
        startedAt: row.startedAt,
        endedGracefullyAt: row.endedAt ?? undefined,
        userManagerStopAt: row.userManagerStopAt ?? undefined,
      };
    },
  };
}

/**
 * Migration 7: a run records when its stop began if the user manager was stopping as a whole, at a
 * reboot, a shutdown or a logout, so the next start resumes every seat that stop ended, whatever ended
 * it first (15-fleet-commands.md section 2.5). Every run before it reads as stopped on its own.
 */
export const USER_MANAGER_STOP_MIGRATION_SQL = `
  ALTER TABLE daemon_runs ADD COLUMN user_manager_stop_at INTEGER;
  `;

/** Migration 9: kernel boot identity detects reboots even when shutdown never reached the daemon. */
export const HOST_BOOT_ID_MIGRATION_SQL = `
  ALTER TABLE daemon_runs ADD COLUMN boot_id TEXT;
  `;
