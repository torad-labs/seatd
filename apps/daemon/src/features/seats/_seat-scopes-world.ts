import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { ScopeLaunch, ScopeLimits, SeatScopes } from "./seat-scopes.port.ts";

/*
 * The world SeatScopes' suite runs in (seat-scopes.contract.ts, .dev/plans/macos-support, milestones 04 and 10): what
 * each implementation's test hands the suite, so the suite starts programs in scopes without knowing how.
 */

/**
 * What the world's program does once started: idle, ignore the stop's signal, hold memory, or fork; start processes
 * that get away from it (one in its own session, one whose parent exited); start its child through a second scope's
 * launch; fork more each time it is sent the stop's signal; or run the host's own shell and sleep, whose environment
 * the host may hide, with a second sleep under `nohup` disowned.
 */
export type Program =
  | { readonly kind: "idle" }
  | { readonly kind: "ignoresStop" }
  | { readonly kind: "holds"; readonly mebibytes: number }
  | { readonly kind: "forks"; readonly count: number }
  | { readonly kind: "strays" }
  | { readonly kind: "nests"; readonly inner: ScopeLaunch }
  | { readonly kind: "forksOnStop" }
  | { readonly kind: "system" };

/** A program the world started in a scope: its leader, the one child the leader started first, and any that strayed. */
export interface StartedProgram {
  readonly leader: number;
  readonly child: number;
  readonly strays?: readonly number[];
}

export interface ScopeWorld {
  readonly scopes: SeatScopes;
  /** Who is in this world's scopes. */
  readonly membership: ContainmentMembership;
  /** Scopes of another daemon's root, on the same host. */
  readonly otherRoot: SeatScopes;
  /** Scopes whose survivor scan cannot answer. */
  readonly unanswerable: SeatScopes;
  /** A second adapter over this world's root, as a daemon restarted after the first was discarded builds. */
  again(): SeatScopes;
  /**
   * The limits the suite prepares under: a stop timeout of a second or two, and caps small enough that a program the
   * suite starts to pass one never reaches the host's own (64 to 128 MiB of memory, 64 tasks).
   */
  readonly limits: ScopeLimits & { readonly memoryMax: string; readonly tasksMax: number };
  /** The memory a program holds that stays well under the limits' memory cap, in MiB. */
  readonly underMebibytes: number;
  /** The memory a program holds that passes the limits' memory cap, in MiB. */
  readonly overMebibytes: number;
  /**
   * Starts `program` in the launch, and resolves once its child runs: for `nests`, once that child is inside the second
   * scope, which a launch with a wrapper takes a moment to place it in.
   */
  start(launch: ScopeLaunch, program: Program): Promise<StartedProgram>;
  /** Whether the process is gone, waiting a short while for it to be reaped. */
  isGone(pid: number): Promise<boolean>;
  /** Whether the program the world started with this leader still runs, after a moment for the host to act. */
  isRunning(leader: number): Promise<boolean>;
  /** The world's clock, in ms. */
  now(): number;
  /** Ends everything the world started. */
  end(): Promise<void>;
}
