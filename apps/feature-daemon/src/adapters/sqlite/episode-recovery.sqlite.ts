import type { Database, Statement } from "bun:sqlite";

export interface RecoveryQueries {
  readonly selectShutDownSince: Statement<{ seat: string }, [number]>;
  readonly selectEndedSince: Statement<{ seat: string }, [number]>;
  readonly selectRebootableSince: Statement<{ seat: string }, [number]>;
}

export function recoveryQueries(database: Database): RecoveryQueries {
  return {
    // The few episodes a drain stamped, each kept only when no later episode of its seat opened. Each of these three
    // reads the whole table, which a daemon does only when it resumes the seats a stop ended.
    selectShutDownSince: database.query<{ seat: string }, [number]>(
      "SELECT drained.seat AS seat FROM episodes AS drained WHERE drained.end_reason = 'daemon_shutdown' AND drained.ended_at >= ? AND NOT EXISTS (SELECT 1 FROM episodes AS later WHERE later.id > drained.id AND later.seat = drained.seat) ORDER BY drained.id ASC",
    ),
    // The same look for any end a stop can cause: every one but a kill the fleet asked for and a failed spawn.
    selectEndedSince: database.query<{ seat: string }, [number]>(
      "SELECT ended.seat AS seat FROM episodes AS ended WHERE ended.end_reason NOT IN ('killed', 'spawn_failed') AND ended.ended_at >= ? AND NOT EXISTS (SELECT 1 FROM episodes AS later WHERE later.id > ended.id AND later.seat = ended.seat) ORDER BY ended.id ASC",
    ),
    selectRebootableSince: database.query<{ seat: string }, [number]>(
      "SELECT interrupted.seat AS seat FROM episodes AS interrupted WHERE (interrupted.end_reason IS NULL OR (interrupted.ended_at >= ? AND (interrupted.end_reason IN ('daemon_shutdown', 'fault_truncated') OR (interrupted.end_reason = 'signaled' AND interrupted.exit_signal IN ('SIGHUP', 'SIGTERM'))))) AND NOT EXISTS (SELECT 1 FROM episodes AS later WHERE later.id > interrupted.id AND later.seat = interrupted.seat) ORDER BY interrupted.id ASC",
    ),
  };
}
