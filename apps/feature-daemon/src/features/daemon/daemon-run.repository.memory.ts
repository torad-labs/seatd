import type { DaemonRun, DaemonRunId, DaemonRunRepository } from "./daemon-run.repository.ts";

/** A run id is a row number: a whole number from 1, as the database's rowid is. */
function isDaemonRunId(value: number): value is DaemonRunId {
  return Number.isInteger(value) && value >= 1;
}

/** Daemon runs held in memory, for tests and for a daemon run without a database. */
export function createDaemonRunRepositoryMemory(): DaemonRunRepository {
  const runs: DaemonRun[] = [];

  function start(
    at: number,
    pid: number,
    options: { readonly bootId?: string | undefined } = {},
  ): DaemonRunId {
    const id = runs.length + 1;
    if (!isDaemonRunId(id)) {
      throw new Error(`${id} is not a daemon run id`);
    }
    runs.push({
      id,
      pid,
      bootId: options.bootId,
      startedAt: at,
      endedGracefullyAt: undefined,
      userManagerStopAt: undefined,
    });
    return id;
  }

  /** The run's place in the list, which throws for a run this repository never started. */
  function indexOf(id: DaemonRunId): { readonly index: number; readonly run: DaemonRun } {
    const index = runs.findIndex((candidate) => candidate.id === id);
    const run = runs[index];
    if (run === undefined) {
      throw new Error(`no daemon run ${id}`);
    }
    return { index, run };
  }

  function endGracefully(id: DaemonRunId, at: number): void {
    const { index, run } = indexOf(id);
    if (run.endedGracefullyAt === undefined) {
      runs[index] = { ...run, endedGracefullyAt: at };
    }
  }

  function recordUserManagerStop(id: DaemonRunId, at: number): void {
    const { index, run } = indexOf(id);
    if (run.userManagerStopAt === undefined) {
      runs[index] = { ...run, userManagerStopAt: at };
    }
  }

  function previous(): DaemonRun | undefined {
    return runs.at(-1);
  }

  return { start, endGracefully, recordUserManagerStop, previous };
}
