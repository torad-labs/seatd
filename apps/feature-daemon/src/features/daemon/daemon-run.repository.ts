declare const daemonRunIdBrand: unique symbol;

/** One run of the daemon, from its start to its exit. Only the repository makes one. */
export type DaemonRunId = number & { readonly [daemonRunIdBrand]: "DaemonRunId" };

export interface DaemonRun {
  readonly id: DaemonRunId;
  readonly pid: number;
  /** The host kernel's boot identity, or undefined for runs before it was recorded or unavailable. */
  readonly bootId: string | undefined;
  /** Wall time in ms. */
  readonly startedAt: number;
  /** Wall time in ms of the graceful end, or undefined when the run crashed, was killed, or still runs. */
  readonly endedGracefullyAt: number | undefined;
  /**
   * Wall time in ms the run's stop began, when the user manager was stopping as a whole at a reboot, a
   * shutdown or a logout, or undefined when the run stopped on its own or still runs (15-fleet-commands.md
   * section 2.5).
   */
  readonly userManagerStopAt: number | undefined;
}

/**
 * The daemon's run markers, which tell the next start whether to recover open episodes
 * (08-repositories-and-storage.md, table `daemon_runs`).
 */
export interface DaemonRunRepository {
  start(at: number, pid: number, options?: { readonly bootId?: string | undefined }): DaemonRunId;
  /** The first graceful end wins; a second call leaves the run as it was. */
  endGracefully(id: DaemonRunId, at: number): void;
  /** Records that the run's stop, begun at `at`, is the user manager's. The first record wins. */
  recordUserManagerStop(id: DaemonRunId, at: number): void;
  /** The run started last. Read before `start`, it is the previous run. */
  previous(): DaemonRun | undefined;
}
