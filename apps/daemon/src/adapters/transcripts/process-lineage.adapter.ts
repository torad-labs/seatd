import type { ContainmentKey } from "@seatd/host/containment-membership.port";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { messageOf } from "@seatd/protocol/thrown-error";
import type {
  SeatLineageProcess,
  SeatProcessCandidate,
  SeatProcessLineage,
} from "#features/seats/seat-process-inspection.port.ts";
import type { Host } from "./harness-processes.ts";
import type { ProcessOwner } from "./process-observation.types.ts";
import { LEADER_NOT_IN_SCOPE, seatScopeOf } from "./process-reads.policy.ts";

/** Parents a member may stand below its leader. A harness runs a handful deep; past this the scope answers. */
const MAX_DEPTH = 32;

interface LineageRequest {
  readonly owner: ProcessOwner;
  readonly member: SeatProcessCandidate;
  /** The seat's scope, which every step must be in; undefined for a seat without one. */
  readonly containment: ContainmentKey | undefined;
}

type WalkAnswer = Exclude<SeatProcessLineage, { readonly kind: "unknown" }>;

/**
 * One process's parent, terminal and start, or undefined when it is gone. One the host cannot read throws. Its
 * identity, not its fact: a walk climbs through processes of other users (sshd-session, login and launchd above every
 * process of the user on a Mac), whose fact a host may refuse.
 */
function stepOf(facts: ProcessFacts, pid: number): SeatLineageProcess | undefined {
  const read = facts.identity(pid);
  if (read.kind === "absent") {
    return undefined;
  }
  if (read.kind === "unreadable") {
    throw new Error(`process identity is unavailable: ${read.reason}`);
  }
  const { start, parent, terminal } = read.value;
  return { pid, identity: start, parent, tty: terminal };
}

function requiredStep(facts: ProcessFacts, pid: number): SeatLineageProcess {
  const step = stepOf(facts, pid);
  if (step === undefined) {
    throw new Error("a process in the lineage ended while it was read");
  }
  return step;
}

/**
 * Whether the process is in the seat's scope. Asked only where a process cannot leave its containment, so that
 * membership is proof; a membership that proves neither throws, and the lineage is unknown, never outside.
 */
function isInside(host: Host, request: LineageRequest, pid: number): boolean {
  const { containment } = request;
  if (containment === undefined || host.membership.canLeave) {
    return true;
  }
  const membership = host.membership.membership(containment, pid);
  if (membership === "unknown") {
    throw new Error("the process's scope membership is unreadable");
  }
  return membership === "inside";
}

/** Throws why the leader is not in the seat's scope, where the host keeps the grouping and says it is not. */
function requireLeaderInside(host: Host, request: LineageRequest): void {
  const { containment, owner } = request;
  if (containment === undefined || host.membership.canLeave) {
    return;
  }
  const placed = host.membership.membership(containment, owner.pid);
  if (placed !== "inside") {
    throw new Error(LEADER_NOT_IN_SCOPE[placed]);
  }
}

type Climb =
  | { readonly kind: "leader" }
  | { readonly kind: "outside" }
  | { readonly kind: "unresolved"; readonly reason: string };

function endOfParents(request: LineageRequest): Exclude<Climb, { readonly kind: "leader" }> {
  if (request.containment === undefined) {
    // A seat without a scope is its leader's tree, which a lineage that ends without the leader is not in.
    return { kind: "outside" };
  }
  return { kind: "unresolved", reason: "the member's parents end without the leader" };
}

/** Climbs from the chain's member up its parents to the leader: whether it got there, proved it never will, or why not. */
function climb(host: Host, request: LineageRequest, chain: SeatLineageProcess[]): Climb {
  let current = chain.at(-1);
  while (current !== undefined && current.pid !== request.owner.pid) {
    if (chain.length > MAX_DEPTH) {
      return { kind: "unresolved", reason: "the member's parents run past the lineage budget" };
    }
    if (current.parent === 0) {
      return endOfParents(request);
    }
    const parent = requiredStep(host.facts, current.parent);
    if (!isInside(host, request, parent.pid)) {
      return { kind: "unresolved", reason: "the member's parents leave the seat scope" };
    }
    chain.push(parent);
    current = parent;
  }
  return { kind: "leader" };
}

function walk(host: Host, request: LineageRequest, sampledAt: number): WalkAnswer {
  const { owner, member } = request;
  const leader = requiredStep(host.facts, owner.pid);
  requireLeaderInside(host, request);
  const first = stepOf(host.facts, member.pid);
  if (first === undefined || first.identity !== member.procStart) {
    return { kind: "outside", sampledAt, leader, chain: [] };
  }
  const chain: [SeatLineageProcess, ...SeatLineageProcess[]] = [first];
  if (!isInside(host, request, member.pid)) {
    return { kind: "outside", sampledAt, leader, chain };
  }
  const reached = climb(host, request, chain);
  if (reached.kind === "outside") {
    return { kind: "outside", sampledAt, leader, chain };
  }
  if (reached.kind === "unresolved") {
    return { kind: "unresolved", sampledAt, leader, reason: reached.reason };
  }
  if (chain.at(-1)?.identity !== leader.identity) {
    throw new Error("the leader process identity changed during the lineage walk");
  }
  return { kind: "descendant", sampledAt, leader, chain };
}

function isSameStep(facts: ProcessFacts, before: SeatLineageProcess): boolean {
  const after = stepOf(facts, before.pid);
  return after !== undefined && after.identity === before.identity && after.parent === before.parent;
}

/** Every process the walk stood on still has the identity, parent and scope membership the walk saw. */
function isUnchanged(host: Host, request: LineageRequest, answer: WalkAnswer): boolean {
  if (!(isSameStep(host.facts, answer.leader) && isInside(host, request, answer.leader.pid))) {
    return false;
  }
  if (answer.kind === "unresolved") {
    return true;
  }
  return answer.chain.every(
    (step) =>
      isSameStep(host.facts, step) && (answer.kind === "outside" || isInside(host, request, step.pid)),
  );
}

/**
 * One member's lineage, read up its parents to the seat's leader and read again, each step bound by its start and,
 * with a scope, by its membership of the scope. It reads no other process in the scope, so a scope past the
 * whole-scope budgets still answers for the processes its leader started.
 */
export function traceLineage(
  host: Host,
  request: { readonly owner: ProcessOwner; readonly member: SeatProcessCandidate },
): SeatProcessLineage {
  const sampledAt = Date.now();
  try {
    const scope = seatScopeOf(request.owner);
    let containment: ContainmentKey | undefined;
    if (scope !== undefined) {
      containment = { id: scope, leader: request.owner.pid };
    }
    const walking = { ...request, containment };
    const answer = walk(host, walking, sampledAt);
    if (!isUnchanged(host, walking, answer)) {
      throw new Error("process or scope identity changed during the lineage walk");
    }
    return answer;
  } catch (error) {
    return { kind: "unknown", sampledAt, reason: messageOf(error) };
  }
}

/** The leader's identity a known lineage read, for the identity guard every observation of a seat's leader keeps. */
export function lineageLeaderIdentity(answer: SeatProcessLineage): string | undefined {
  if (answer.kind === "unknown") {
    return undefined;
  }
  return answer.leader.identity;
}
