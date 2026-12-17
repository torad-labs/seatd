import type {
  ContainmentKey,
  ContainmentMembership,
  Membership,
} from "@seatd/host/containment-membership.port";
import type { ProcessFact, ProcessFacts } from "@seatd/host/process-facts.port";
import { MAX_PROCESSES, ownReadFrom, topologyOf, withChildrenAmong } from "./observed-processes.ts";
import type { ObservedProcess, ProcessObservation, ProcessOwner } from "./process-observation.types.ts";
import { knownValue, LEADER_NOT_IN_SCOPE, seatScopeOf } from "./process-reads.policy.ts";

/*
 * The leader and its direct children in its scope (in its tree without one): all that choosing whose environment
 * names the harness's paths reads (process-environment.adapter.ts). It counts no other process's threads, so the
 * browsers, servers and tests a seat's tools run beside its harness never put that choice past a budget, as the walk
 * of the whole scope is when a seat holds more than 64 processes or 256 threads. That walk stays what the seat's
 * activity, descriptors and peers are read from. Its answer carries no scope mark, as it is not checked against one.
 */

/** What the harness's processes are read through. */
interface Host {
  readonly facts: ProcessFacts;
  readonly membership: ContainmentMembership;
}

/**
 * What a seat's scope covers: all of its processes where the host keeps the grouping, and only its leader's terminal
 * and tree where a process can leave it (session containment), which reads as a tree: "detached processes may be
 * unobserved", and never the complete scope a quiet seat or an exclusive writer is judged by.
 */
function coverageOf(host: Host): "scope" | "tree" {
  if (host.membership.canLeave) {
    return "tree";
  }
  return "scope";
}

/** The direct child as its topology, or none when it is outside the leader's scope or ended before it was read. */
function childOf(
  host: Host,
  child: { readonly containment: ContainmentKey | undefined; readonly pid: number },
): ObservedProcess[] {
  const { containment, pid } = child;
  // A child that cannot be shown to be in the seat's scope cannot be shown to be the seat's.
  if (containment !== undefined && host.membership.membership(containment, pid) !== "inside") {
    return [];
  }
  const topology = topologyOf(host.facts, pid);
  if (topology.kind === "absent") {
    return [];
  }
  return [knownValue(topology)];
}

/** Where the host places the leader in its seat's scope; a seat with no scope is its leader's tree, which it heads. */
function leaderPlacementOf(
  host: Host,
  owner: ProcessOwner,
  containment: ContainmentKey | undefined,
): Membership {
  if (containment === undefined) {
    return "inside";
  }
  return host.membership.membership(containment, owner.pid);
}

/** The leader and its children as each of the leader's threads lists them, those outside its scope left out. */
function listedHarness(
  host: Host,
  owner: ProcessOwner,
  containment: ContainmentKey | undefined,
): ObservedProcess[] {
  const placed = leaderPlacementOf(host, owner, containment);
  if (placed !== "inside") {
    throw new Error(LEADER_NOT_IN_SCOPE[placed]);
  }
  const leader = knownValue(topologyOf(host.facts, owner.pid));
  const children = leader.children.flatMap((pid) => childOf(host, { containment, pid }));
  return [{ ...leader, children: children.map((child) => child.pid) }, ...children];
}

/** Each member's fact, one stat read each, leaving out one that ended; undefined when any cannot be read. */
function factsOf(facts: ProcessFacts, pids: readonly number[]): ProcessFact[] | undefined {
  const read: ProcessFact[] = [];
  for (const pid of pids) {
    const fact = facts.fact(pid);
    if (fact.kind === "unreadable") {
      return undefined;
    }
    if (fact.kind === "known") {
      read.push(fact.value);
    }
  }
  return read;
}

/**
 * The leader and its children in its scope, found among the scope's members by the parent each one's stat line names,
 * where the host keeps the grouping: a member is in the scope, which is what each listed child was checked for, and no
 * thread's list is read. Undefined when the members cannot all be read within one scan's budget, for the leader's own
 * lists to be read instead.
 */
function memberHarness(host: Host, containment: ContainmentKey): ObservedProcess[] | undefined {
  const members = host.membership.members(containment, { processes: MAX_PROCESSES });
  if (members.kind !== "known") {
    return undefined;
  }
  const scope = factsOf(host.facts, members.value.pids);
  const leader = scope?.find((fact) => fact.pid === containment.leader);
  if (scope === undefined || leader === undefined) {
    return undefined;
  }
  const children = scope.flatMap((fact) => {
    if (fact.parent !== leader.pid) {
      return [];
    }
    const own = ownReadFrom(host.facts, fact);
    if (own.kind === "absent") {
      return [];
    }
    return [knownValue(own)];
  });
  const kept = [knownValue(ownReadFrom(host.facts, leader)), ...children];
  // Parentage among what was kept: a child that ended between its stat and its threads is neither held nor named.
  return withChildrenAmong(
    kept,
    kept.map((own) => ({ pid: own.process.pid, parent: own.parent })),
  );
}

function reasonOf(error: unknown, otherwise: string): string {
  if (error instanceof Error) {
    return error.message;
  }
  return otherwise;
}

/** A fresh read of the leader and its direct children in its scope (in its tree without one). */
function harnessScan(host: Host, owner: ProcessOwner): ProcessObservation {
  const sampledAt = Date.now();
  try {
    const scope = seatScopeOf(owner);
    let containment: ContainmentKey | undefined;
    let coverage: "scope" | "tree" = "tree";
    let processes: ObservedProcess[] | undefined;
    if (scope !== undefined) {
      containment = { id: scope, leader: owner.pid };
      coverage = coverageOf(host);
    }
    if (containment !== undefined && coverage === "scope") {
      processes = memberHarness(host, containment);
    }
    processes ??= listedHarness(host, owner, containment);
    return { kind: "known", sampledAt, coverage, scopeIdentity: undefined, processes };
  } catch (error) {
    return { kind: "unknown", sampledAt, reason: reasonOf(error, "harness observation failed") };
  }
}

export { coverageOf, harnessScan, reasonOf };
