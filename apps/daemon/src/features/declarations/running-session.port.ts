import type { SeatName } from "#kernel/seat-name.ts";

/** A session a live seat runs, and the seat process it was found from. */
export interface RunningSession {
  readonly sessionId: string;
  /**
   * The process whose start found the file that holds the session. Undefined when the seat's
   * declaration pins the session, which names its file by id alone, whatever process runs.
   */
  readonly process: { readonly pid: number } | undefined;
}

/**
 * The harness session a live seat runs now, as the daemon finds it on disk (docs/cli-reference.md §3.3).
 * For a seat whose harness pins no session it is the session its transcript is read from: the one its
 * declaration names when its file is on disk, otherwise the one its running process began. Restart
 * asks before it stops such a seat, so the resume continues the conversation the seat was in, and
 * only when the declarations service started that process.
 */
export interface RunningSessionPort {
  /** Undefined when the seat runs no session that can be told apart from another live seat's. */
  sessionOf(seat: SeatName): RunningSession | undefined;
}
