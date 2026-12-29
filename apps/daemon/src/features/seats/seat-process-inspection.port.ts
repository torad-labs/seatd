import type { RunState } from "@seatd/host/process-facts.port";
import type { ProcessStart } from "@seatd/host/process-start";
import type { ScopeName } from "#kernel/scope-name.ts";

/** The daemon-owned process that anchors a seat's scope or descendant tree. */
export interface SeatProcessOwner {
  readonly pid: number;
  readonly scope?: ScopeName | undefined;
}

/** A process as a caller reported it, as a wrapper: its start binds the PID against reuse. */
export interface SeatProcessCandidate {
  readonly pid: number;
  readonly procStart: string;
}

/** The fields from an authoritative ownership snapshot a process check keeps through its revalidation. */
export interface SeatObservedProcess {
  readonly pid: number;
  /** Its start, which binds the pid against reuse. */
  readonly identity: ProcessStart;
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

export type SeatProcessObservation =
  | {
      readonly kind: "known";
      readonly sampledAt: number;
      readonly coverage: "scope" | "tree";
      readonly scopeIdentity: string | undefined;
      readonly processes: readonly SeatObservedProcess[];
    }
  | { readonly kind: "unknown"; readonly sampledAt: number; readonly reason: string };

/** A process the kernel names one step of a lineage: its start binds the PID, and its parent is the next step. */
export interface SeatLineageProcess {
  readonly pid: number;
  readonly identity: string;
  readonly parent: number;
  readonly tty: number;
}

/**
 * Whether a candidate descends from the seat's leader through parents that are all in the seat's scope (all alive, in
 * its tree, without one), as one bounded walk up the candidate's parents saw it, read twice and unchanged.
 * `outside` is proof the candidate is not the seat's: it is gone, its PID was reused, it is outside the scope, or,
 * without a scope, its parents end without passing the leader. `unresolved` proves neither, as a candidate reparented
 * away from the leader inside the scope, so the scope's own membership has to answer.
 */
export type SeatProcessLineage =
  | {
      readonly kind: "descendant";
      readonly sampledAt: number;
      readonly leader: SeatLineageProcess;
      /** From the candidate up to the leader, both included. */
      readonly chain: readonly [SeatLineageProcess, ...SeatLineageProcess[]];
    }
  | {
      readonly kind: "outside";
      readonly sampledAt: number;
      readonly leader: SeatLineageProcess;
      /** What the walk read of the candidate's parents before it proved it outside; empty when it is gone. */
      readonly chain: readonly SeatLineageProcess[];
    }
  | {
      readonly kind: "unresolved";
      readonly sampledAt: number;
      readonly leader: SeatLineageProcess;
      readonly reason: string;
    }
  | { readonly kind: "unknown"; readonly sampledAt: number; readonly reason: string };

/** The existing ProcessObserver's bounded scope/tree authority, seen through the seat feature's narrow port. */
export interface SeatProcessObserver {
  observe(owner: SeatProcessOwner, options?: { readonly isFresh?: boolean }): SeatProcessObservation;
  revalidate(owner: SeatProcessOwner, observation: SeatProcessObservation): boolean;
  /** The candidate's own lineage, which reads no other process, so a scope past the scan's budgets still answers. */
  lineage(owner: SeatProcessOwner, candidate: SeatProcessCandidate): SeatProcessLineage;
}

export type SeatProcessInspection =
  | { readonly state: "owned"; readonly isForeground: boolean }
  | { readonly state: "not-owned"; readonly isForeground: undefined }
  | { readonly state: "unknown"; readonly isForeground: undefined };

/**
 * A bounded, point-in-time proof over the candidate's lineage, or the observer's authoritative scope/tree snapshot
 * when the lineage proves nothing, and the host's current facts of both processes.
 * It authorizes nothing after it returns; callers re-check any later action in that action's own boundary.
 */
export interface SeatProcessInspector {
  check(owner: SeatProcessOwner, candidate: SeatProcessCandidate): Promise<SeatProcessInspection>;
}
