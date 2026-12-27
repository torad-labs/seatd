import type { SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { WorkLabel } from "#kernel/work-label.ts";

/**
 * How a declare or a start changes the seat's work label: a label replaces the stored one, clearing takes it off,
 * and neither keeps it.
 */
export interface WorkLabelChange {
  readonly work?: WorkLabel | undefined;
  readonly shouldClearWork?: boolean | undefined;
}

export interface DeclareInput extends WorkLabelChange {
  readonly seat: string;
  readonly provider: string;
  readonly workDir: string;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly extraArgs?: readonly string[] | undefined;
  /** Refuses when a durable declaration or live seat already owns this name. */
  readonly ifAbsent?: boolean | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly harnessSessionId?: string | undefined;
  /** Optional for a profile that describes one; absent keeps the same provider's stored endpoint. */
  readonly endpoint?: string | undefined;
  /** The group the seat starts in from now on (28-seat-groups.md); absent keeps the stored one. */
  readonly group?: SeatGroup | undefined;
}

export interface StartInput extends WorkLabelChange {
  readonly seat: string;
  readonly provider?: string | undefined;
  readonly workDir?: string | undefined;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
  readonly extraArgs?: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Never used: a fresh start does not resume, so a given id is dropped with a warning (§3.3). */
  readonly resumeSessionId?: string | undefined;
  readonly harnessSessionId?: string | undefined;
  /** The group the seat starts in, this time and from now on (28-seat-groups.md); absent keeps the stored one. */
  readonly group?: SeatGroup | undefined;
  /** Aborts when the caller's connection closes, which ends the start while it waits for the seat before it to end. */
  readonly connectionLost?: AbortSignal | undefined;
}

export interface ResumeInput {
  readonly seat: string;
  readonly sessionId?: string | undefined;
  /** As a start's; a restart ignores it, since it has stopped the seat already and must bring it back. */
  readonly connectionLost?: AbortSignal | undefined;
}

/** A seat `recover` started, and whether its wake turn reached it, as a start's answer says (§3.3). */
export interface RecoveredSeat {
  readonly seat: SeatName;
  readonly pid: number;
  readonly isWakeSent: boolean;
  /** What its start warned of, as `start`'s warnings; absent when it warned of nothing. */
  readonly warnings?: readonly string[] | undefined;
}

export interface RecoverResult {
  readonly recovered: readonly RecoveredSeat[];
  readonly failed: readonly { readonly seat: SeatName; readonly reason: string }[];
}

/** A seat a resume after a drain did not resume, and why. */
export interface UnresumedSeat {
  readonly seat: SeatName;
  readonly reason: string;
}

/**
 * What resuming the seats a graceful drain stopped came to (docs/cli-reference.md section 2.5): the seats
 * resumed in their own sessions, the ones left stopped for a reason that is no fault, and the ones whose
 * resume failed.
 */
export interface DrainResumeResult {
  readonly resumed: readonly RecoveredSeat[];
  readonly skipped: readonly UnresumedSeat[];
  readonly failed: readonly UnresumedSeat[];
}
