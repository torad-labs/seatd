import type { Read } from "./process-facts.port.ts";

/*
 * Who is in a seat's containment (.dev/plans/macos-support, milestone 03): the grouping the host keeps a seat's
 * processes in, a cgroup on Linux. The daemon's process scan and lineage walk ask it, and so will the launcher. Each
 * platform's adapter is in its own folder; the contract's suite is containment-membership.contract.ts.
 */

/**
 * `inside` and `outside` are proofs. `entering` is a leader that is still the wrapper which moves itself into its
 * containment (`systemd-run --scope`), and still where the process that started it is: not inside yet, and no proof
 * that it left. It is never `inside`, so a caller asking whether a process is in a containment counts it out. `unknown`
 * is neither, and never a reason to act.
 */
export type Membership = "inside" | "outside" | "entering" | "unknown";

/** Every process in one containment, as one read saw them. */
export interface Members {
  /** Changes when the containment with this id is no longer the same one. */
  readonly mark: string;
  /** Sorted. */
  readonly pids: readonly number[];
}

/**
 * How much one read of a containment's members may cost, counted in the processes it reads. Never in time: a busy host
 * takes time from a read that is doing no more work, and a read that finished is the answer however long it took.
 */
export interface MemberBudget {
  /** Past this many members the answer is `unreadable`, never a short list. */
  readonly processes: number;
}

/** Which containment: its id, and the leader the containment was made for, which must be in it. */
export interface ContainmentKey {
  readonly id: string;
  readonly leader: number;
}

/**
 * Synchronous, as ProcessFacts is: the scan reads a containment twice and compares. The id is opaque here; the
 * daemon's own type for it stays in the daemon.
 */
export interface ContainmentMembership {
  /** False where the host keeps the grouping and a process cannot leave it. True where membership is evidence. */
  readonly canLeave: boolean;
  /** Every process in the containment. `unreadable` when its leader is not in it, or the budget ran out. */
  members(containment: ContainmentKey, budget: MemberBudget): Read<Members>;
  /**
   * Whether `pid` is in the containment, as its leader's own membership places it. Asked of the leader itself, it is
   * the leader's own placement: a leader that has left the containment, or has ended, is `outside`, so a seat whose
   * leader is gone can be told from one the host cannot read; one not moved into it yet is `entering`, never `outside`.
   */
  membership(containment: ContainmentKey, pid: number): Membership;
}
