import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type {
  SeatLineageProcess,
  SeatProcessCandidate,
  SeatProcessInspection,
  SeatProcessInspector,
  SeatProcessLineage,
  SeatProcessObservation,
  SeatProcessObserver,
  SeatProcessOwner,
} from "#features/seats/seat-process-inspection.port.ts";

interface ProcessStat {
  readonly identity: string;
  readonly pgrp: number;
  readonly tty: number;
  readonly tpgid: number;
}

/** The identity, group and terminal the host reports for `pid` now, or undefined when it reports none. */
function statOf(facts: ProcessFacts, pid: number): ProcessStat | undefined {
  const read = facts.fact(pid);
  if (read.kind !== "known") {
    return undefined;
  }
  const { start, group, terminal, foregroundGroup } = read.value;
  return { identity: start, pgrp: group, tty: terminal, tpgid: foregroundGroup };
}

function isSameStat(left: ProcessStat, right: ProcessStat): boolean {
  return (
    left.identity === right.identity &&
    left.pgrp === right.pgrp &&
    left.tty === right.tty &&
    left.tpgid === right.tpgid
  );
}

const TRANSIENT_PROCESS_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ESRCH",
  "EACCES",
  "EPERM",
  "ENOTDIR",
]);

function isTransientProcessError(error: unknown): boolean {
  return (
    error instanceof Error &&
    "code" in error &&
    typeof error.code === "string" &&
    TRANSIENT_PROCESS_CODES.has(error.code)
  );
}

function unknown(): { readonly state: "unknown"; readonly isForeground: undefined } {
  return { state: "unknown", isForeground: undefined };
}

function revalidated(
  observer: SeatProcessObserver,
  owner: SeatProcessOwner,
  observation: SeatProcessObservation,
): boolean {
  try {
    return observer.revalidate(owner, observation);
  } catch (error) {
    if (isTransientProcessError(error)) {
      return false;
    }
    throw error;
  }
}

/** A process as the ownership proof saw it: the identity and terminal a stat read later must still show. */
interface ProvenProcess {
  readonly identity: string;
  readonly tty: number;
}

function foregroundOf(input: {
  readonly facts: ProcessFacts;
  readonly owner: SeatProcessOwner;
  readonly candidate: SeatProcessCandidate;
  readonly root: ProvenProcess;
  readonly member: ProvenProcess;
  /** Whether the ownership proof still holds once the stats are read. */
  isStillProven(): boolean;
}): boolean | undefined {
  const { candidate, member, owner, root, facts } = input;
  const rootBefore = statOf(facts, owner.pid);
  const candidateBefore = statOf(facts, candidate.pid);
  const rootAfter = statOf(facts, owner.pid);
  const candidateAfter = statOf(facts, candidate.pid);
  if (
    rootBefore === undefined ||
    candidateBefore === undefined ||
    rootAfter === undefined ||
    candidateAfter === undefined
  ) {
    return undefined;
  }
  if (!(isSameStat(rootBefore, rootAfter) && isSameStat(candidateBefore, candidateAfter))) {
    return undefined;
  }
  if (
    rootBefore.identity !== root.identity ||
    candidateBefore.identity !== member.identity ||
    rootBefore.tty !== root.tty ||
    candidateBefore.tty !== member.tty ||
    !input.isStillProven()
  ) {
    return undefined;
  }
  // The terminal's foreground process group is the one the leader's controlling terminal names in tpgid.
  return (
    rootAfter.tty !== 0 && candidateAfter.tty === rootAfter.tty && candidateAfter.pgrp === rootAfter.tpgid
  );
}

function owned(isForeground: boolean | undefined): SeatProcessInspection {
  if (isForeground === undefined) {
    return unknown();
  }
  return { state: "owned", isForeground };
}

/** The whole scope's (or tree's) membership, bounded by the observer's budgets, for a lineage that proved nothing. */
function inspectScope(
  facts: ProcessFacts,
  observer: SeatProcessObserver,
  request: { readonly owner: SeatProcessOwner; readonly candidate: SeatProcessCandidate },
): SeatProcessInspection {
  const { owner, candidate } = request;
  const observation = observer.observe(owner, { isFresh: true });
  if (observation.kind !== "known") {
    return unknown();
  }
  const root = observation.processes.find((process) => process.pid === owner.pid);
  if (root === undefined) {
    return unknown();
  }
  const member = observation.processes.find((process) => process.pid === candidate.pid);
  if (member === undefined || member.identity !== candidate.procStart) {
    if (!revalidated(observer, owner, observation)) {
      return unknown();
    }
    return { state: "not-owned", isForeground: undefined };
  }
  if (!revalidated(observer, owner, observation)) {
    return unknown();
  }
  return owned(
    foregroundOf({
      facts,
      owner,
      candidate,
      root,
      member,
      isStillProven: (): boolean => revalidated(observer, owner, observation),
    }),
  );
}

function sameChain(left: readonly SeatLineageProcess[], right: readonly SeatLineageProcess[]): boolean {
  return (
    left.length === right.length &&
    left.every((step, index) => step.pid === right[index]?.pid && step.identity === right[index]?.identity)
  );
}

/** A second walk that finds the very chain the first one did, so the proof held across the foreground's reads. */
function lineageHolds(
  trace: (owner: SeatProcessOwner, candidate: SeatProcessCandidate) => SeatProcessLineage,
  request: { readonly owner: SeatProcessOwner; readonly candidate: SeatProcessCandidate },
  chain: readonly SeatLineageProcess[],
): boolean {
  try {
    const again = trace(request.owner, request.candidate);
    return again.kind === "descendant" && sameChain(chain, again.chain);
  } catch (error) {
    if (isTransientProcessError(error)) {
      return false;
    }
    throw error;
  }
}

function inspect(
  facts: ProcessFacts,
  observer: SeatProcessObserver,
  request: { readonly owner: SeatProcessOwner; readonly candidate: SeatProcessCandidate },
): SeatProcessInspection {
  const trace = observer.lineage?.bind(observer);
  if (trace === undefined) {
    return inspectScope(facts, observer, request);
  }
  const lineage = trace(request.owner, request.candidate);
  if (lineage.kind === "unknown") {
    return unknown();
  }
  if (lineage.kind === "outside") {
    return { state: "not-owned", isForeground: undefined };
  }
  if (lineage.kind === "unresolved") {
    return inspectScope(facts, observer, request);
  }
  const [member] = lineage.chain;
  if (member === undefined) {
    return unknown();
  }
  return owned(
    foregroundOf({
      facts,
      ...request,
      root: lineage.leader,
      member,
      isStillProven: (): boolean => lineageHolds(trace, request, lineage.chain),
    }),
  );
}

/**
 * Binds an externally reported PID to a seat only when its lineage reaches the seat's leader through processes all in
 * the seat's scope (in its tree without one), or, when the lineage proves nothing, the observer's authoritative
 * scope/tree membership holds it, and the host's current identity agrees before and after the two reads of each
 * process. This is observation, not a continuing grant: a caller that acts later must establish its own authority
 * again.
 */
export function createSeatProcessInspection(options: {
  readonly observer: SeatProcessObserver;
  /** The same host facts the observer reads. */
  readonly facts: ProcessFacts;
}): SeatProcessInspector {
  const { observer, facts } = options;
  return {
    check: (owner: SeatProcessOwner, candidate: SeatProcessCandidate): Promise<SeatProcessInspection> =>
      Promise.resolve(inspect(facts, observer, { owner, candidate })),
  };
}
