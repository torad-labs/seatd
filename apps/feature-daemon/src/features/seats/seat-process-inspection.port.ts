import type { RunState } from "@seatd/host/process-facts.port";
import type { ScopeName } from "#kernel/scope-name.ts";

/** The daemon-owned process that anchors a seat's scope or descendant tree. */
export interface SeatProcessOwner {
  readonly pid: number;
  readonly scope?: ScopeName | undefined;
}

/** A wrapper PID as its caller observed it: its start binds the PID against reuse. */
export interface SeatProcessCandidate {
  readonly pid: number;
  readonly procStart: string;
}

/** The fields from an authoritative ownership snapshot a process check keeps through its revalidation. */
export interface SeatObservedProcess {
  readonly pid: number;
  readonly identity: string;
  readonly run: RunState;
  readonly cpuTicks: number;
  readonly tty: number;
  readonly hasTerminalInputWait: boolean;
  readonly tasks: readonly string[];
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

/** One step of a lineage: a process bound by its start, and the parent the next step is. */
export interface SeatLineageProcess {
  readonly pid: number;
  readonly identity: string;
  readonly parent: number;
  readonly tty: number;
}

/**
 * A candidate's walk up its parents to the seat's leader, every step in the seat's scope (in its tree without one).
 * `descendant` and `outside` are proofs; `unresolved` leaves the answer to the whole scope's membership.
 */
export type SeatProcessLineage =
  | {
      readonly kind: "descendant";
      readonly sampledAt: number;
      readonly leader: SeatLineageProcess;
      readonly chain: readonly SeatLineageProcess[];
    }
  | {
      readonly kind: "outside";
      readonly sampledAt: number;
      readonly leader: SeatLineageProcess;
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
  lineage?(owner: SeatProcessOwner, candidate: SeatProcessCandidate): SeatProcessLineage;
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
