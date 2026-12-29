/** Which seats a resume looks for, after a stop that ended them (docs/cli-reference.md). */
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

/** What the daemon needs from the seats it runs, in its own words (docs/architecture.md). */
export interface SeatFleet {
  /**
   * Takes over every seat the terminal holder kept from the daemon before this one, before recovery
   * reads the open episodes (docs/architecture.md). Nothing to take over in-process.
   * Rejects when the holder cannot be reached, which ends the start.
   */
  takeOver(): Promise<void>;
  /** Persists restore intent before the current run is recorded or background launches begin. */
  prepareRecovery(drained: DrainedSeats | undefined): void;
  /**
   * Resumes, one after another and each in its own session, the declared seats whose restore intent is stored and
   * nothing has started since (docs/cli-reference.md), even when this start follows a crash in the same boot. It never
   * rejects: what each seat's resume came to is logged, and one seat's failure never stops the rest.
   */
  resumePending(): Promise<void>;
  /**
   * Stamps `faultTruncated` every open episode no seat this daemon took over holds. After a run that
   * ended gracefully, those are the seats the terminal holder did not hand back. Returns how many
   * episodes were stamped (`Main.kt:195-238`).
   */
  recoverOpenEpisodes(options: { isPreviousRunGraceful: boolean }): number;
  /** Re-adopts surviving non-managed pipe seats whose processes outlived a crashed daemon before serving begins. */
  recoverPipes?(options: { readonly bootId: string | undefined }): Promise<void>;
  liveCount(): number;
  /**
   * Stamps every seat that is not settled `daemonShutdown`, stops every scope, and waits for them
   * up to the deadline. With a terminal holder, it hands the seats to the holder for the next daemon instead,
   * unless `shouldEndSeats` says the holder stops with this daemon (docs/architecture.md). The wait ends early when every seat left is stuck, a scope that would not
   * stop. Returns how many seats had not settled when it ended, the stuck ones among them, plus
   * every ended episode whose terminal stamp could not be written and is still pending, so the run
   * is not marked graceful while an episode is left open on disk.
   */
  drain(options: { deadlineMs: number; shouldEndSeats: boolean }): Promise<{ readonly unsettled: number }>;
}
