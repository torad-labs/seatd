import type { RunState } from "@seatd/host/process-facts.port";
import type { StartForm } from "@seatd/host/process-start";

export interface ProcessOwner {
  readonly pid: number;
  /** The daemon's persisted unique seat scope; never the shared holder/service group. */
  readonly scope?: string | undefined;
  readonly startedAtMs?: number | undefined;
}

export interface ObservedProcess {
  readonly pid: number;
  /** Its start, which binds the pid against reuse. */
  readonly identity: string;
  readonly run: RunState;
  readonly cpuTicks: number;
  readonly tty: number;
  /** A read of the current controlling tty; this does not prove ownership of the allocated seat PTY. */
  readonly hasTerminalInputWait: boolean;
  /** Its threads, each an opaque id: compared and counted, never read. */
  readonly tasks: readonly string[];
  /** Its direct children; read through a seat's scope, only those inside that scope. */
  readonly children: readonly number[];
}

export type ProcessObservation =
  | {
      readonly kind: "known";
      readonly sampledAt: number;
      readonly coverage: "scope" | "tree";
      readonly scopeIdentity: string | undefined;
      readonly processes: readonly ObservedProcess[];
    }
  | { readonly kind: "unknown"; readonly sampledAt: number; readonly reason: string };

/** A process the kernel names one step of a lineage: its start binds the PID, and its parent is the next step. */
export interface LineageProcess {
  readonly pid: number;
  readonly identity: string;
  readonly parent: number;
  readonly tty: number;
}

/** A process as a caller reported it: its start binds the PID against reuse. */
export interface LineageMember {
  readonly pid: number;
  readonly procStart: string;
}

/**
 * Whether a member descends from the seat's leader through parents that are all in the seat's scope (all alive, in its
 * tree, without one), as one bounded walk up the member's parents saw it, read twice and unchanged.
 * `outside` is proof the member is not the seat's: it is gone, its PID was reused, it is outside the scope, or,
 * without a scope, its parents end without passing the leader. `unresolved` proves neither, as a member reparented
 * away from the leader inside the scope, so the scope's own membership has to answer.
 */
export type ProcessLineage =
  | {
      readonly kind: "descendant";
      readonly sampledAt: number;
      readonly leader: LineageProcess;
      /** From the member up to the leader, both included. */
      readonly chain: readonly LineageProcess[];
    }
  | {
      readonly kind: "outside";
      readonly sampledAt: number;
      readonly leader: LineageProcess;
      /** What the walk read of the member's parents before it proved the member outside; empty when it is gone. */
      readonly chain: readonly LineageProcess[];
    }
  | {
      readonly kind: "unresolved";
      readonly sampledAt: number;
      readonly leader: LineageProcess;
      readonly reason: string;
    }
  | { readonly kind: "unknown"; readonly sampledAt: number; readonly reason: string };

export type OwnedEnvironment =
  | {
      readonly kind: "resolved";
      /** Only profile path-template variables requested by the caller; never a process's whole environment. */
      readonly values: ReadonlyMap<string, string | undefined>;
      /**
       * Re-reads the selected process and requested variables. The answer was read once, so it is asked before the answer
       * is used, or a session found through it is recorded.
       */
      isCurrent(): boolean;
    }
  | { readonly kind: "unavailable" };

/** Transcript evidence that can prove a direct child, rather than its launched leader, is the harness. */
export interface OwnedHarnessEvidence {
  /** Avoids reading environments for children with no live profile transcript evidence. */
  isCandidate(process: ObservedProcess): boolean;
  /**
   * Whether a candidate's evidence can only be found through its environment, as a process record's can: the record
   * is in the folder the environment names. A candidate whose environment the host does not show then has none and
   * stays the ordinary child it is, as every Apple binary a harness runs as a tool is on macOS. Otherwise the
   * candidate holds evidence already, and a root that cannot be read refuses.
   */
  readonly isFoundThroughEnvironment?: boolean;
  /** The candidate's profile-resolved root has live evidence written by that process itself. */
  matches(process: ObservedProcess, values: ReadonlyMap<string, string | undefined>): boolean;
  /** Incomplete competing evidence forbids selecting a child or falling back to the launch root. */
  isInconclusive?(): boolean;
}

export interface OwnedEnvironmentRequest {
  readonly requested: readonly string[];
  readonly evidence?: (() => OwnedHarnessEvidence) | undefined;
}

export interface FileIdentity {
  readonly device: bigint;
  readonly inode: bigint;
}

export interface WritableFile extends FileIdentity {
  /** Undefined for a path longer than the host can say. */
  readonly path: string | undefined;
  /** Every observed process with a writable descriptor for this file. */
  readonly pids?: readonly number[];
}

/** A writable file whose path the host said. */
export interface NamedFile extends WritableFile {
  readonly path: string;
}

/** The writable regular files of a seat's processes, or unknown: never a partial set. */
export type ProcessWriters =
  | {
      readonly kind: "complete";
      readonly coverage: "scope" | "tree";
      readonly files: readonly WritableFile[];
    }
  | { readonly kind: "unknown" };

/**
 * The writable regular files of the processes placed in some seats that those seats' own scans do not reach, or
 * unknown: never a partial set.
 */
export type StrayWriters =
  | { readonly kind: "complete"; readonly files: readonly WritableFile[] }
  | { readonly kind: "unknown" };

export interface ProcessObserver {
  observe(owner: ProcessOwner, options?: { readonly isFresh?: boolean }): ProcessObservation;
  revalidate(owner: ProcessOwner, observation: ProcessObservation): boolean;
  /** One member's lineage up to the leader, read without walking the scope, so a crowded scope still answers. */
  lineage?(owner: ProcessOwner, member: LineageMember): ProcessLineage;
  /**
   * The launched leader's environment, unless one direct child has unique live transcript evidence under
   * its profile-resolved root. Process shape alone never promotes a child over a directly launched harness.
   */
  resolveOwnedEnvironment?(owner: ProcessOwner, options: OwnedEnvironmentRequest): OwnedEnvironment;
  /**
   * A bounded snapshot of writable regular-file descriptors for the leader and every process observed with it.
   * A missing or unreadable process, changed topology or exhausted budget is unknown, never an empty writer set.
   */
  writers(owner: number | ProcessOwner, options?: { readonly isFresh?: boolean }): ProcessWriters;
  /**
   * What a seat's writers scan at `tree` coverage leaves out: the writable regular files of each process carrying one
   * of these seats' placement outside the seat's own members, as one pass over the user's processes finds them, where
   * a process can leave its seat. None where the host keeps the grouping. Absent, a tree scan excludes nothing.
   */
  strayWriters?(owners: readonly ProcessOwner[], options?: { readonly isFresh?: boolean }): StrayWriters;
  /**
   * An observed process's start (its `identity`) as a program records it in `form`, for comparing a record another
   * program wrote: the host's ProcessFacts' own writing, undefined for a form the host does not write.
   */
  startAs(identity: string, form: StartForm): string | undefined;
}
