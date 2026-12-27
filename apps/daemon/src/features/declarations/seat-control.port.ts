import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatInputRefused } from "#kernel/input-refusal.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { NewSeatNameRefusal, SeatName } from "#kernel/seat-name.ts";
import type { WorkLabel } from "#kernel/work-label.ts";

/**
 * The `SeatControl` port the declarations feature uses to talk to seats (§8), plus the one write
 * the wake turn needs (§3.3). No other seat capability is reachable from this feature.
 */
export interface SeatStartRequest {
  readonly seat: SeatName;
  readonly provider: string | undefined;
  readonly workDir: string | undefined;
  readonly model: string | undefined;
  readonly effort: string | undefined;
  readonly extraArgs: readonly string[] | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  /** Internal automatic restoration identity; never supplied by the wire protocol. */
  readonly recoveryAttempt?: string | undefined;
  readonly resumeSessionId: string | undefined;
  /**
   * The new session a fresh start pins its harness to, or the one its declared args name, which no verb answers
   * either (docs/agent-integration.md section 3.1): the argv `seatInfo` and `status` show has it as `{session}`.
   */
  readonly pinnedSessionId?: string | undefined;
  /** Only for a provider whose harness takes one: the declared model endpoint, passed in the profile's variable. */
  readonly endpoint: string | undefined;
  /** The group the seat runs in (28-seat-groups.md); undefined runs it where a seat with no group runs. */
  readonly group?: SeatGroup | undefined;
  /** The declaration's work label, which the seat's list row and status show. */
  readonly work?: WorkLabel | undefined;
  readonly mode: "fresh" | "resume" | "restart";
}

export interface SeatStartOutcome {
  readonly seat: SeatName;
  readonly pid: number;
  readonly token: string;
  /**
   * The fields the running extensions answered for the episode, appended to the reply after the
   * core's keys, in order. A declared seat carries no episode label, so today it is always none.
   */
  readonly extensionFields: readonly (readonly [key: string, value: string])[];
  readonly episode: EpisodeId | undefined;
  /**
   * Whether the wake turn reached the seat. The seats side reports false: the declarations service
   * owns the wake, writes it through `SeatControl.write` after the spawn, and sets the value the
   * caller sees. A value set here is never passed on.
   */
  readonly isWakeSent: boolean;
  readonly warnings: readonly string[];
}

export type SeatStartFailure =
  | { readonly kind: "shuttingDown" }
  | { readonly kind: "alreadyLive"; readonly seat: SeatName }
  | { readonly kind: "notDeclared" }
  | { readonly kind: "labelTaken"; readonly label: string }
  | { readonly kind: "capacityExhausted"; readonly detail: string }
  | { readonly kind: "providerUntrusted"; readonly detail: string }
  | { readonly kind: "resumeRefused"; readonly reason: string }
  | { readonly kind: "launchFailed"; readonly reason: string }
  /** A name a new seat may not have, refused before anything is stored or launched (docs/agent-integration.md section 5). */
  | { readonly kind: "nameRefused"; readonly refusal: NewSeatNameRefusal }
  /** A cap above the daemon's ceiling for a seat (28-seat-groups.md); a declared start asks none today. */
  | { readonly kind: "capAboveCeiling"; readonly reason: string }
  /** A cap this host's containment cannot hold; a declared start asks none today. */
  | { readonly kind: "capNotHeld"; readonly reason: string };

export interface SeatGone {
  readonly kind: "seatGone";
  readonly seat: SeatName;
}

/** A stop the seat's daemon will not make, and why: the seat runs on. */
export interface SeatStopRefused {
  readonly kind: "stopRefused";
  readonly reason: string;
}

export interface SeatControl {
  start(request: SeatStartRequest): Promise<Result<SeatStartOutcome, SeatStartFailure>>;
  /**
   * Kills the seat. Resolves once the kill is issued and, for a scoped seat, its first scope stop
   * has answered. The seat can still be alive after that: `isAlive` stays true until the process
   * exit is seen.
   */
  stop(seat: SeatName): Promise<Result<void, SeatGone | SeatStopRefused>>;
  /**
   * True from the spawn until the seat's process exit is seen, a seat being killed included. A seat
   * that is not alive can still be refused `alreadyLive` by `start`: the seat service keeps its record
   * until its scope is proven empty after the exit.
   */
  isAlive(seat: SeatName): boolean;
  /**
   * Waits while the seat is ending: told to stop with its exit still to be seen, or exited with its scope still to be
   * proven empty. Ok at once when it is not, a running seat included. A stop asked for meanwhile ends the wait with a
   * failure that says so, as do the end of the caller's connection, the quiesce and the deadline, which is monotonic
   * and the seat service's own when none is given.
   */
  untilEnded(
    seat: SeatName,
    options?: {
      readonly connectionLost?: AbortSignal | undefined;
      readonly deadline?: number | undefined;
    },
  ): Promise<Result<void, SeatStartFailure>>;
  /** True while a live seat or a spawn awaiting admission holds this name. */
  isNameHeld(seat: SeatName): boolean;
  /**
   * Removes the row a seat whose process has exited keeps in `list`, its tombstone. A seat still running or still
   * settling is left as it is. Says whether a row was removed.
   */
  forgetExited(seat: SeatName): boolean;
  /** The pid of the seat's current generation, once its process exists; undefined before and for no seat. */
  pidOf(seat: SeatName): number | undefined;
  isShellSeat(seat: SeatName): boolean;
  /** As for `ServerSeats.write`, a holderLost failure does not establish whether the bytes arrived. */
  write(seat: SeatName, bytes: Uint8Array): Result<void, SeatGone | SeatInputRefused>;
}
