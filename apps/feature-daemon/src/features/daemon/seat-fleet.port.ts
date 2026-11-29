/** Which seats a resume looks for, after a stop that ended them (15-fleet-commands.md section 2.5). */
export interface DrainedSeats {
  /** The seats whose newest episode a drain stamped `daemonShutdown` at or after this. */
  readonly since: number;
  /**
   * After a stop that was the user manager's, the seats whose newest episode anything but a kill or a failed
   * spawn ended at or after this, when the stop began. Undefined after a stop of the daemon's own.
   */
  readonly endedSince: number | undefined;
  /** A changed kernel boot restores the newest interrupted episodes, including shutdown signal races. */
  readonly isNewBoot?: boolean;
}

/** What the daemon needs from the seats it runs, in its own words (03-layers-and-boundaries.md). */
export interface SeatFleet {
  /**
   * Takes over every seat the terminal holder kept from the daemon before this one, before recovery
   * reads the open episodes (20-terminal-holder.md section 6.2). Nothing to take over in-process.
   * Rejects when the holder cannot be reached, which ends the start.
   */
  takeOver(): Promise<void>;
  /** Persists restore intent before the current run is recorded or background launches begin. */
  prepareRecovery?(drained: DrainedSeats | undefined): void;
  /** Restores durable pending intent even when this start follows a crash in the same boot. */
  resumePending?(drained: DrainedSeats | undefined): Promise<void>;
  /**
   * Stamps `faultTruncated` every open episode no seat this daemon took over holds. After a run that
   * ended gracefully, those are the seats the terminal holder did not hand back. Returns how many
   * episodes were stamped (`Main.kt:195-238`).
   */
  recoverOpenEpisodes(options: { isPreviousRunGraceful: boolean }): number;
  /**
   * Resumes, one after another and each in its own session, the declared seats the drained ones name and
   * nothing has started since (15-fleet-commands.md section 2.5). It never rejects: what each seat's resume
   * came to is logged, and one seat's failure never stops the rest.
   */
  resumeDrained(drained: DrainedSeats): Promise<void>;
  liveCount(): number;
  /**
   * Stamps every seat that is not settled `daemonShutdown`, stops every scope, and waits for them
   * up to the deadline. With a terminal holder, it hands the seats to the holder for the next daemon instead,
   * unless `shouldEndSeats` says the holder stops with this daemon (20-terminal-holder.md section 6.3). The wait ends early when every seat left is stuck, a scope that would not
   * stop. Returns how many seats had not settled when it ended, the stuck ones among them, plus
   * every ended episode whose terminal stamp could not be written and is still pending, so the run
   * is not marked graceful while an episode is left open on disk.
   */
  drain(options: { deadlineMs: number; shouldEndSeats: boolean }): Promise<{ readonly unsettled: number }>;
}
