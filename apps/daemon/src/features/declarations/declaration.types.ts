import type { Result } from "#kernel/result.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { WorkLabel } from "#kernel/work-label.ts";

/**
 * The warning a verb answers with when it was given a session id it does not use: a fresh `start`
 * never resumes, so the id it was given is dropped and the caller is told (docs/cli-reference.md §3.3).
 */
export const DISCARDED_SESSION_ID_WARNING = "discardedSessionIdWarning";

/**
 * The warning a start, resume or restart answers with when the seat started and runs, but the store refused the
 * session it runs onto its declaration: the seat is up, and a later resume continues the session the row still names.
 */
export const SESSION_NOT_RECORDED_WARNING = "sessionNotRecordedWarning";

/** A stored seat declaration, one row of `seat_declarations` (§2.1). */
export interface StoredDeclaration {
  readonly seat: SeatName;
  readonly provider: string;
  readonly workDir: string;
  readonly model: string | undefined;
  readonly effort: string;
  readonly extraArgs: readonly string[];
  /** Launch environment overrides, retained across daemon restarts and reboot recovery. */
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** The group the seat runs in at each start (28-seat-groups.md); absent runs it with no group. */
  readonly group?: SeatGroup | undefined;
  /** The work the seat is part of, shown at every start; absent when no caller labelled it. */
  readonly work?: WorkLabel | undefined;
  /**
   * The harness session the seat runs: the id a fresh start pinned it to, the one a resume continued,
   * the one found on disk, or the one declared for it. Its transcript is found by it, and a resume
   * continues it.
   */
  readonly harnessSessionId: string | undefined;
  /**
   * Only for a provider whose harness takes one, and required there: the loopback or `unix:` model
   * endpoint the harness is given in its profile's variable (docs/cli-reference.md section 2.2).
   * Absent for every other provider.
   */
  readonly endpoint: string | undefined;
  readonly declaredAt: number;
  readonly updatedAt: number;
}

/**
 * A stored row whose cells no longer read back as a declaration (a hand-edited `extra_args`, for
 * one). The reason names the cell and never repeats its content, which may hold caller args.
 */
export interface CorruptDeclaration {
  readonly seat: SeatName;
  readonly reason: string;
}

/** Which folder a row declares its seat in, and when it last changed: what a reader that only watches rows needs. */
export interface DeclarationMark {
  readonly seat: SeatName;
  readonly workDir: string;
  readonly updatedAt: number;
}

/** One stored row as read: the declaration, or why it cannot be used. */
export type DeclarationRead = Result<StoredDeclaration, CorruptDeclaration>;
