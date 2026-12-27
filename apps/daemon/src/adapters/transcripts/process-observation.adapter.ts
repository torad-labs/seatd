import type { ContainmentKey, ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { coverageOf, harnessScan, reasonOf } from "./harness-processes.ts";
import { collectProcesses, MAX_PROCESSES, ownReadOf, topologyOf } from "./observed-processes.ts";
import { resolveOwnedEnvironment } from "./process-environment.adapter.ts";
import { lineageLeaderIdentity, traceLineage } from "./process-lineage.adapter.ts";
import type {
  LineageMember,
  ObservedProcess,
  OwnedEnvironmentRequest,
  ProcessLineage,
  ProcessObservation,
  ProcessObserver,
  ProcessOwner,
} from "./process-observation.types.ts";
import {
  knownValue,
  ProcessReadUnavailableError,
  seatScopeOf,
  startsWrittenBy,
} from "./process-reads.policy.ts";
import { createRootIdentityGuard, observedLeaderIdentity } from "./process-roots.adapter.ts";
import { createStrayWriters } from "./process-stray-writers.adapter.ts";
import { createProcessWriters } from "./process-writers.adapter.ts";
import { isExpectedFsError } from "./transcript-files.ts";

/*
 * The seat's processes, read through the host's two contracts (.dev/plans/macos-support, milestone 03): ProcessFacts
 * for what each process is, ContainmentMembership for who is in the seat's scope. Every read is bounded and read twice,
 * and the seat is unknown when, between the two, its scope's members or mark changed, a process's life changed, or in
 * a tree a process's children changed. The rest of what is read of a process (its run state, CPU time, threads and
 * terminal-input wait) is a sample from the first read, never compared. Nothing here knows which platform answers.
 */

const MAX_CACHE = 256;
const CACHE_MS = 200;

/** What the observer reads the host through. */
interface Host {
  readonly facts: ProcessFacts;
  readonly membership: ContainmentMembership;
}

function sameIds(left: readonly (number | string)[], right: readonly (number | string)[]): boolean {
  return left.join(" ") === right.join(" ");
}

/** The scope's members as the containment reads them now, within the scan's budget. */
function membersOf(host: Host, containment: ContainmentKey): ReturnType<ContainmentMembership["members"]> {
  return host.membership.members(containment, { processes: MAX_PROCESSES });
}

/**
 * Whether `before` is still the process read, the same life of its pid; in a tree, with the same children too. Its
 * threads are not compared: they are kept as the first read sampled them (activity counts them), and no answer that
 * must be whole rests on them. Its open files are read until its threads hold still (ProcessFacts.openFiles), and its
 * children, listed thread by thread in a tree, are compared here whole; a child of a thread that ended is its
 * process's still.
 */
function sameProcess(facts: ProcessFacts, before: ObservedProcess, coverage: "scope" | "tree"): boolean {
  // A scope's members are compared whole (`validate`), so a child that came or went is seen there, never here.
  if (coverage === "scope") {
    const after = ownReadOf(facts, before.pid);
    return after.kind === "known" && after.value.process.identity === before.identity;
  }
  const after = topologyOf(facts, before.pid);
  return (
    after.kind === "known" &&
    after.value.identity === before.identity &&
    sameIds(before.children, after.value.children)
  );
}

/**
 * Whether the scope still holds exactly the processes it held, under the same mark, and each process is still the one
 * read. A process that left the scope is gone from its members, so membership needs no read of its own here.
 */
function validate(host: Host, owner: ProcessOwner, observation: ProcessObservation): boolean {
  if (observation.kind === "unknown") {
    return false;
  }
  const scope = seatScopeOf(owner);
  // An observation read from the scope's members is checked against them again, whatever it covers.
  if (observation.coverage === "scope" || observation.scopeIdentity !== undefined) {
    if (scope === undefined) {
      return false;
    }
    const members = membersOf(host, { id: scope, leader: owner.pid });
    const observed = observation.processes.map((entry) => entry.pid).sort((left, right) => left - right);
    if (
      members.kind !== "known" ||
      members.value.mark !== observation.scopeIdentity ||
      !sameIds(members.value.pids, observed)
    ) {
      return false;
    }
  }
  return observation.processes.every((before) => sameProcess(host.facts, before, observation.coverage));
}

/** Every process in the seat's scope, or, for a seat without one, in its leader's tree. */
function scan(host: Host, owner: ProcessOwner): ProcessObservation {
  const sampledAt = Date.now();
  try {
    const scope = seatScopeOf(owner);
    let scopeIdentity: string | undefined;
    let pending = [owner.pid];
    let coverage: "scope" | "tree" = "tree";
    if (scope !== undefined) {
      const members = knownValue(membersOf(host, { id: scope, leader: owner.pid }));
      scopeIdentity = members.mark;
      pending = [...members.pids];
      coverage = coverageOf(host);
    }
    const processes = collectProcesses(host.facts, pending, { isTree: scope === undefined, coverage });
    const observation: ProcessObservation = { kind: "known", sampledAt, coverage, scopeIdentity, processes };
    if (!validate(host, owner, observation)) {
      throw new Error("process or scope identity changed during observation");
    }
    return observation;
  } catch (error) {
    return { kind: "unknown", sampledAt, reason: reasonOf(error, "process observation failed") };
  }
}

/** The key a seat's observations are cached and guarded under. */
function keyOf(owner: ProcessOwner): string {
  return `${owner.pid}:${owner.startedAtMs ?? ""}:${owner.scope ?? ""}`;
}

function revalidateObservation(host: Host, owner: ProcessOwner, observation: ProcessObservation): boolean {
  try {
    return validate(host, owner, observation);
  } catch (error) {
    if (error instanceof ProcessReadUnavailableError || isExpectedFsError(error)) {
      return false;
    }
    throw error;
  }
}

/**
 * Shared cheap ownership and CPU snapshots over the host's facts and the seat's containment, with a separate scan and
 * budget for descriptors. The composition root picks both contracts for the platform it runs on.
 */
export function createProcessObserver(host: Host): ProcessObserver {
  const cache = new Map<string, ProcessObservation>();
  const roots = createRootIdentityGuard({
    facts: host.facts,
    sample: (owner: ProcessOwner) => scan(host, owner),
    retire: (key: string): void => {
      cache.delete(key);
    },
    identityOf: observedLeaderIdentity,
  });
  // The harness's own reads keep the same tie of a seat's key to its leader's first identity, in a guard of their
  // own: they are never cached, so there is nothing for a retired key to drop.
  const harnessRoots = createRootIdentityGuard({
    facts: host.facts,
    sample: (owner: ProcessOwner) => harnessScan(host, owner),
    retire: (): void => undefined,
    identityOf: observedLeaderIdentity,
  });
  // One member's lineage keeps the tie in a guard of its own too, uncached, as a process check reads it fresh.
  const lineageRoots = createRootIdentityGuard({
    facts: host.facts,
    sample: (request: ProcessOwner & { readonly member: LineageMember }) =>
      traceLineage(host, { owner: request, member: request.member }),
    retire: (): void => undefined,
    identityOf: lineageLeaderIdentity,
  });
  const observe = (owner: ProcessOwner, request: { readonly isFresh?: boolean } = {}): ProcessObservation => {
    const key = keyOf(owner);
    const cached = cache.get(key);
    if (request.isFresh !== true && cached !== undefined && Date.now() - cached.sampledAt < CACHE_MS) {
      return cached;
    }
    const answer = roots.observe(key, owner);
    if (cache.size >= MAX_CACHE) {
      cache.clear();
    }
    cache.set(key, answer);
    return answer;
  };
  const revalidate = (owner: ProcessOwner, observation: ProcessObservation): boolean =>
    revalidateObservation(host, owner, observation);
  return {
    observe,
    revalidate,
    lineage: (owner: ProcessOwner, member: LineageMember): ProcessLineage =>
      lineageRoots.observe(keyOf(owner), { pid: owner.pid, scope: owner.scope, member }),
    resolveOwnedEnvironment: (owner: ProcessOwner, options: OwnedEnvironmentRequest) =>
      resolveOwnedEnvironment(
        {
          facts: host.facts,
          observeHarness: (seat: ProcessOwner) => harnessRoots.observe(keyOf(seat), seat),
        },
        owner,
        options,
      ),
    writers: createProcessWriters({ facts: host.facts, observer: { observe, revalidate } }),
    strayWriters: createStrayWriters(host),
    startAs: startsWrittenBy(host.facts),
  };
}
export type {
  ProcessObservation,
  ProcessObserver,
  ProcessOwner,
} from "./process-observation.types.ts";
