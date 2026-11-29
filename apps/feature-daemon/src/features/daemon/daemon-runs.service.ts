import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { DaemonCore } from "./daemon-core.types.ts";
import type { DaemonRun, DaemonRunId, DaemonRunRepository } from "./daemon-run.repository.ts";
import type { DrainedSeats, SeatFleet } from "./seat-fleet.port.ts";
import type { UserManager } from "./user-manager.port.ts";

/** What this run keeps of the runs: its own record, and the seats the previous run's stop leaves to resume. */
interface RunsState {
  runId: DaemonRunId | undefined;
  /** The seats the previous run's stop ended, to resume once the daemon serves, or undefined for none. */
  drained: DrainedSeats | undefined;
}

interface RunsContext {
  readonly deps: DaemonRunsDeps;
  readonly core: DaemonCore;
  readonly state: RunsState;
}

/**
 * The seats the previous run's stop leaves to resume (15-fleet-commands.md section 2.5). After a graceful
 * run, the ones its drain stopped. After a run whose stop was the user manager's, at a reboot, a shutdown or a
 * logout, also every one that stop ended, whatever ended it first, graceful run or not. A changed host boot
 * also restores interrupted latest episodes when shutdown left no usable marker. A crash in one boot restores none.
 */
function drainedBy(previous: DaemonRun | undefined, bootId: string | undefined): DrainedSeats | undefined {
  const endedSince = previous?.userManagerStopAt;
  if (previous?.bootId !== undefined && bootId !== undefined && previous.bootId !== bootId) {
    return { since: previous.startedAt, endedSince, isNewBoot: true };
  }
  if (previous?.endedGracefullyAt !== undefined) {
    return { since: previous.startedAt, endedSince };
  }
  if (endedSince !== undefined) {
    return { since: endedSince, endedSince };
  }
  return undefined;
}

/**
 * Takes over the seats the terminal holder kept, then reads the previous run before recording this one
 * (08-repositories-and-storage.md, Recovery; 20-terminal-holder.md section 6.2). A holder that cannot be
 * reached ends the start as a crash, with exit 1.
 */
async function recover(context: RunsContext): Promise<void> {
  const { deps, core, state } = context;
  await deps.fleet.takeOver();
  const previous = deps.runs.previous();
  const isPreviousRunGraceful = previous?.endedGracefullyAt !== undefined;
  state.drained = drainedBy(previous, deps.config.bootId);
  // A changed boot snapshots open episodes before recovery stamps them. The new host's wall clock
  // can precede the previous run's timestamps, and its recovery stamp must not hide an open candidate.
  if (state.drained?.isNewBoot === true) {
    deps.fleet.prepareRecovery?.(state.drained);
  }
  const recoveredEpisodes = deps.fleet.recoverOpenEpisodes({ isPreviousRunGraceful });
  if (state.drained?.isNewBoot !== true) {
    deps.fleet.prepareRecovery?.(state.drained);
  }
  state.runId = deps.runs.start(deps.clock.now(), deps.config.pid, { bootId: deps.config.bootId });
  if (recoveredEpisodes > 0) {
    deps.logger.warn("recovered open episodes no seat this daemon took over holds as faultTruncated", {
      recoveredEpisodes,
      isPreviousRunGraceful,
    });
  }
  core.dispatch({ kind: "recoveryDone", recoveredEpisodes });
}

/**
 * Restores interrupted seats after a recorded stop, a changed host boot, or previously persisted intent.
 * A crash in the same boot still retries unfinished restoration (15-fleet-commands.md section 2.5).
 */
function resumeDrainedSeats(context: RunsContext): void {
  const { deps, core, state } = context;
  if (deps.fleet.resumePending !== undefined) {
    core.inBackground(deps.fleet.resumePending(state.drained));
    return;
  }
  if (state.drained !== undefined) {
    core.inBackground(deps.fleet.resumeDrained(state.drained));
  }
}

function runIdOf(state: RunsState, what: string): DaemonRunId {
  if (state.runId === undefined) {
    throw new Error(`${what} before this run was recorded`);
  }
  return state.runId;
}

function markGraceful(context: RunsContext): void {
  const { deps, state } = context;
  deps.runs.endGracefully(runIdOf(state, "markGraceful"), deps.clock.now());
}

/**
 * Records that this stop, begun at `stopBeganAt`, is the user manager's. A record that cannot be written is
 * logged and the drain goes on: its seats end as the manager's stop ends them, and do not resume.
 */
function recordUserManagerStop(context: RunsContext, stopBeganAt: number): void {
  const { deps, state } = context;
  try {
    deps.runs.recordUserManagerStop(runIdOf(state, "recordUserManagerStop"), stopBeganAt);
    deps.logger.info(
      "the user manager is stopping as a whole; the seats end with this stop and resume at the next start",
      {
        stopBeganAt,
      },
    );
  } catch (error) {
    deps.logger.error("the user manager's stop could not be recorded; the seats it ends will not resume", {
      error,
    });
  }
}

/**
 * The drain at a stop. When the user manager is stopping as a whole, it stops the terminal holder and every
 * seat's scope beside the daemon, so the drain records that and ends the seats itself, as with no holder,
 * rather than hand them to a holder about to stop (20-terminal-holder.md section 6.3). The time the stop began
 * is read before the manager is asked, so a seat its scope's stop ends while the daemon waits on the answer is
 * among the ones the next start resumes. The wait comes out of the drain's deadline.
 */
async function drainSeats(context: RunsContext, deadlineMs: number): Promise<void> {
  const { deps, core } = context;
  const stopBeganAt = deps.clock.now();
  const askedAt = deps.clock.monotonicMs();
  deps.logger.info("draining seats", { liveSeats: deps.fleet.liveCount(), deadlineMs });
  const isUserManagerStopping = await deps.userManager.isStopping();
  if (isUserManagerStopping) {
    recordUserManagerStop(context, stopBeganAt);
  }
  const leftMs = Math.max(0, deadlineMs - (deps.clock.monotonicMs() - askedAt));
  const { unsettled } = await deps.fleet.drain({ deadlineMs: leftMs, shouldEndSeats: isUserManagerStopping });
  if (unsettled > 0) {
    deps.logger.warn("seats not settled when the drain ended; this run will not be marked graceful", {
      unsettled,
    });
  }
  core.dispatch({ kind: "drained", unsettled });
}

/** What the runs read and write: the run markers, the seats, the user manager, the clock, the log and this process's pid. */
export interface DaemonRunsDeps {
  readonly runs: DaemonRunRepository;
  readonly fleet: SeatFleet;
  readonly userManager: UserManager;
  readonly clock: Clock;
  readonly logger: Logger;
  readonly config: { readonly pid: number; readonly bootId?: string | undefined };
}

/**
 * This run's record and what the previous run left (08-repositories-and-storage.md, "Recovery at startup"):
 * the recovery at the start, the resume of the seats the previous run's stop left to resume, the drain at
 * this run's stop, and this run's graceful marker.
 */
export interface DaemonRuns {
  /** Recovers what the previous run left and records this run's start, then feeds `recoveryDone`. */
  recover(): Promise<void>;
  /** Starts the resume of the seats the previous run's stop left to resume, if it left any. */
  resumeDrainedSeats(): void;
  /** Drains the seats within the deadline, then feeds `drained`. */
  drainSeats(deadlineMs: number): void;
  /** Writes this run's graceful marker. */
  markGraceful(): void;
}

export function createDaemonRuns(deps: DaemonRunsDeps, core: DaemonCore): DaemonRuns {
  const context: RunsContext = { deps, core, state: { runId: undefined, drained: undefined } };
  return {
    recover: (): Promise<void> => recover(context),
    resumeDrainedSeats: (): void => resumeDrainedSeats(context),
    drainSeats: (deadlineMs: number): void => core.inBackground(drainSeats(context, deadlineMs)),
    markGraceful: (): void => markGraceful(context),
  };
}
