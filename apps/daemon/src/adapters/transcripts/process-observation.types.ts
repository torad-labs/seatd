import type { ProcessStart, StartForm } from "@seatd/host/process-start";
import type {
  SeatObservedProcess,
  SeatProcessCandidate,
  SeatProcessLineage,
  SeatProcessObservation,
} from "#features/seats/seat-process-inspection.port.ts";

export interface ProcessOwner {
  readonly pid: number;
  /** The daemon's persisted unique seat scope; never the shared holder/service group. */
  readonly scope?: string | undefined;
  readonly startedAtMs?: number | undefined;
}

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
  isCandidate(process: SeatObservedProcess): boolean;
  /**
   * Whether a candidate's evidence can only be found through its environment, as a process record's can: the record
   * is in the folder the environment names. A candidate whose environment the host does not show then has none and
   * stays the ordinary child it is, as every Apple binary a harness runs as a tool is on macOS. Otherwise the
   * candidate holds evidence already, and a root that cannot be read refuses.
   */
  readonly isFoundThroughEnvironment?: boolean;
  /** The candidate's profile-resolved root has live evidence written by that process itself. */
  matches(process: SeatObservedProcess, values: ReadonlyMap<string, string | undefined>): boolean;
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
  observe(owner: ProcessOwner, options?: { readonly isFresh?: boolean }): SeatProcessObservation;
  revalidate(owner: ProcessOwner, observation: SeatProcessObservation): boolean;
  /** One member's lineage up to the leader, read without walking the scope, so a crowded scope still answers. */
  lineage(owner: ProcessOwner, member: SeatProcessCandidate): SeatProcessLineage;
  /**
   * The launched leader's environment, unless one direct child has unique live transcript evidence under
   * its profile-resolved root. Process shape alone never promotes a child over a directly launched harness.
   */
  resolveOwnedEnvironment?(owner: ProcessOwner, options: OwnedEnvironmentRequest): OwnedEnvironment;
  /**
   * A bounded snapshot of writable regular-file descriptors for the leader and every process observed with it.
   * A missing or unreadable process, changed topology or exhausted budget is unknown, never an empty writer set.
   */
  writers(owner: ProcessOwner, options?: { readonly isFresh?: boolean }): ProcessWriters;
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
  startAs(identity: ProcessStart, form: StartForm): string | undefined;
}
