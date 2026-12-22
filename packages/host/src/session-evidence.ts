import type { ContainmentKey, Membership } from "./containment-membership.port.ts";
import type { ProcessFact, ProcessFacts, ProcessIdentity } from "./process-facts.port.ts";
import { placementOf } from "./scope-variables.ts";

/*
 * The evidence session containment places one process by (.dev/plans/macos-support, milestone 10), for a host that
 * keeps no grouping of a seat's processes, in order: the placement variable, which only the daemon sets and every
 * descendant inherits; the seat's own terminal; descent from the seat's leader. The variable is the daemon's placement
 * and wins: a process carrying another scope's id is in that scope, whatever its terminal and its parents say. Reads
 * through ProcessFacts only, and does no I/O of its own.
 */

/** Parents a member may stand below its leader, as the lineage walk allows. */
const MAX_STEPS = 32;

/** What the leader's own placement proves: placed here, placed elsewhere or gone, or neither. */
function leaderPlacement(facts: ProcessFacts, containment: ContainmentKey): Exclude<Membership, "entering"> {
  if (containment.leader <= 0) {
    return "unknown";
  }
  const placement = placementOf(facts, containment.leader);
  if (placement.kind === "absent") {
    return "outside";
  }
  if (placement.kind === "unreadable" || placement.value.scope === undefined) {
    return "unknown";
  }
  if (placement.value.scope === containment.id) {
    return "inside";
  }
  return "outside";
}

/** The leader's fact, where it lives and is not proven placed elsewhere: the root every other evidence starts from. */
function leaderOf(facts: ProcessFacts, containment: ContainmentKey): ProcessFact | undefined {
  if (leaderPlacement(facts, containment) === "outside") {
    return undefined;
  }
  const fact = facts.fact(containment.leader);
  if (fact.kind !== "known") {
    return undefined;
  }
  return fact.value;
}

/**
 * The terminal that is the seat's own: the leader's, where the leader leads that terminal's session. A leader that
 * shares the terminal it was started from (a pipe seat started in someone's shell, or by a daemon run in one) has no
 * terminal of its own, and every process on that terminal is not the seat's. Its parent cannot tell the two apart:
 * once whatever started it dies, its parent is init, on no terminal, and the terminal is still not the seat's.
 */
function ownTerminalOf(leader: ProcessFact): number {
  if (!leader.isSessionLeader) {
    return 0;
  }
  return leader.terminal;
}

/** Whether an identity read again names the same process with the same parent. */
function isUnchanged(facts: ProcessFacts, before: ProcessIdentity): boolean {
  const after = facts.identity(before.pid);
  return after.kind === "known" && after.value.start === before.start && after.value.parent === before.parent;
}

/**
 * Whether `from`'s parents reach the leader within the steps allowed, each step read twice, by identity: a parent may
 * be another user's process (a `sudo` in the seat), whose fact a host may refuse.
 */
function descends(
  facts: ProcessFacts,
  walk: { readonly from: ProcessIdentity; readonly leader: ProcessIdentity },
): boolean {
  const chain = [walk.from];
  let current = walk.from;
  while (current.parent !== walk.leader.pid) {
    if (chain.length > MAX_STEPS || current.parent <= 1) {
      return false;
    }
    const parent = facts.identity(current.parent);
    if (parent.kind !== "known") {
      return false;
    }
    chain.push(parent.value);
    current = parent.value;
  }
  return [...chain, walk.leader].every((step) => isUnchanged(facts, step));
}

/** Whether a process the variable does not place is the seat's by its terminal or by descent from its leader. */
function isOnSeatOrBelow(
  facts: ProcessFacts,
  request: { readonly fact: ProcessFact; readonly leader: ProcessFact },
): boolean {
  const terminal = ownTerminalOf(request.leader);
  if (terminal !== 0 && request.fact.terminal === terminal) {
    return true;
  }
  return descends(facts, { from: request.fact, leader: request.leader });
}

/**
 * A process other than the leader: placed by its variable, then by the seat's terminal or descent; otherwise outside
 * where its environment was read and held no id, and unknown where it could not be read.
 */
function memberPlacement(
  facts: ProcessFacts,
  request: { readonly containment: ContainmentKey; readonly pid: number },
): Exclude<Membership, "entering"> {
  const { containment, pid } = request;
  const fact = facts.fact(pid);
  const placement = placementOf(facts, pid);
  if (fact.kind === "absent" || placement.kind === "absent") {
    return "outside";
  }
  if (placement.kind === "known" && placement.value.scope === containment.id) {
    return "inside";
  }
  if (placement.kind === "known" && placement.value.scope !== undefined) {
    return "outside";
  }
  const leader = leaderOf(facts, containment);
  if (fact.kind === "known" && leader !== undefined && isOnSeatOrBelow(facts, { fact: fact.value, leader })) {
    return "inside";
  }
  if (placement.kind === "known") {
    return "outside";
  }
  return "unknown";
}

export { leaderPlacement, memberPlacement, ownTerminalOf };
