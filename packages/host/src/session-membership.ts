import type {
  ContainmentKey,
  ContainmentMembership,
  MemberBudget,
  Members,
  Membership,
} from "./containment-membership.port.ts";
import type { ProcessFact, ProcessFacts, Read } from "./process-facts.port.ts";
import { type Visited, walkTree } from "./process-tree.ts";
import { type Placement, placementOf } from "./scope-variables.ts";
import { leaderPlacement, memberPlacement, ownTerminalOf } from "./session-evidence.ts";

/*
 * Session containment's membership (.dev/plans/macos-support, milestone 10): ContainmentMembership for a host that
 * keeps no grouping of a seat's processes, so a process can leave (`canLeave`), over the evidence in
 * session-evidence.ts. `members` is what the activity scan reads on every look: the leader, its terminal and its tree,
 * never the user's whole process table. `sweep` is the one pass over that table stop, the survivor scan and the group
 * reading make. An algorithm over ProcessFacts, composed by the daemon and the pipe launcher alike.
 */

/** What session membership reads the host through. */
interface SessionDeps {
  readonly facts: ProcessFacts;
}

/** One pass over the user's processes: where each one whose environment could be read says it was placed. */
type Placements = ReadonlyMap<number, Placement>;

/** One sweep: a scope's id, the leader the daemon started in it when it knows one, and the pass to read, if made. */
interface SweepRequest {
  readonly id: string;
  readonly leader?: number | undefined;
  readonly placements?: Placements | undefined;
  readonly budget: MemberBudget;
}

/** What a read of a scope's members found: its processes and the mark of its leader, or that the leader is gone. */
type Found = Read<Members>;

/**
 * The leader, when the containment may hold it: alive, and placed here or where its environment cannot be read (a
 * restricted binary on macOS). A leader whose environment was read and does not name this scope is not its leader.
 */
function rootOf(facts: ProcessFacts, containment: ContainmentKey): Read<ProcessFact> {
  const fact = facts.fact(containment.leader);
  if (fact.kind !== "known") {
    return fact;
  }
  const placement = placementOf(facts, containment.leader);
  if (placement.kind === "known" && placement.value.scope !== containment.id) {
    return { kind: "unreadable", reason: `the leader ${containment.leader} is not in ${containment.id}` };
  }
  return fact;
}

/** One process of the leader's tree, kept unless it carries another scope's id, which takes its tree with it. */
function visitOf(facts: ProcessFacts, id: string): (pid: number) => Read<Visited<number>> {
  return (pid: number): Read<Visited<number>> => {
    const placement = placementOf(facts, pid);
    if (placement.kind === "known" && placement.value.scope !== undefined && placement.value.scope !== id) {
      return { kind: "absent" };
    }
    const children = facts.children(pid);
    if (children.kind !== "known") {
      return children;
    }
    return { kind: "known", value: { node: pid, children: children.value } };
  };
}

/** The tree under `root`, less any subtree whose top carries another scope's id: the part of it in scope `id`. */
function treeOf(
  deps: SessionDeps,
  request: { readonly id: string; readonly root: number; readonly budget: MemberBudget },
): Read<readonly number[]> {
  return walkTree(request.root, { visit: visitOf(deps.facts, request.id), budget: request.budget });
}

/** Whether a process on the seat's terminal is not another scope's. */
function isOurs(facts: ProcessFacts, request: { readonly id: string; readonly pid: number }): boolean {
  const placement = placementOf(facts, request.pid);
  return !(
    placement.kind === "known" &&
    placement.value.scope !== undefined &&
    placement.value.scope !== request.id
  );
}

/**
 * The processes on the seat's own terminal that are not another scope's, none when it has none. Unreadable, before any
 * of them is read, when the tree and the terminal together hold more processes than the budget.
 */
function matesOf(
  facts: ProcessFacts,
  request: {
    readonly containment: ContainmentKey;
    readonly leader: ProcessFact;
    readonly tree: readonly number[];
    readonly budget: MemberBudget;
  },
): Read<readonly number[]> {
  const { containment, tree, budget } = request;
  const terminal = ownTerminalOf(facts, request.leader);
  if (terminal === 0) {
    return { kind: "known", value: [] };
  }
  const onTerminal = facts.onTerminal(terminal);
  if (onTerminal.kind !== "known") {
    return onTerminal;
  }
  if (new Set([...tree, ...onTerminal.value]).size > budget.processes) {
    return {
      kind: "unreadable",
      reason: `${containment.id}'s tree and terminal hold more than its budget can read`,
    };
  }
  return {
    kind: "known",
    value: onTerminal.value.filter((pid) => isOurs(facts, { id: containment.id, pid })),
  };
}

/** The leader, every process on its own terminal and every descendant, less any that carries another scope's id. */
function membersOf(
  deps: SessionDeps,
  request: { readonly containment: ContainmentKey; readonly budget: MemberBudget },
): Found {
  const { facts } = deps;
  const { containment, budget } = request;
  const root = rootOf(facts, containment);
  if (root.kind !== "known") {
    return root;
  }
  const tree = walkTree(containment.leader, { visit: visitOf(facts, containment.id), budget });
  if (tree.kind !== "known") {
    return tree;
  }
  const mates = matesOf(facts, { containment, leader: root.value, tree: tree.value, budget });
  if (mates.kind !== "known") {
    return mates;
  }
  const pids = [...new Set([...tree.value, ...mates.value])].sort((left, right) => left - right);
  return { kind: "known", value: { mark: `${root.value.pid}:${root.value.start}`, pids } };
}

/**
 * Every process of the user whose environment could be read, by where it says it was placed. Unreadable, before any
 * environment is read, when the user runs more processes than the budget.
 */
function userPlacements(facts: ProcessFacts, budget: MemberBudget): Read<Placements> {
  const pids = facts.ofUser();
  if (pids.kind !== "known") {
    return pids;
  }
  if (pids.value.length > budget.processes) {
    return { kind: "unreadable", reason: "the user runs more processes than the pass's budget can read" };
  }
  const placements = new Map<number, Placement>();
  for (const pid of pids.value) {
    const placement = placementOf(facts, pid);
    if (placement.kind === "known") {
      placements.set(pid, placement.value);
    }
  }
  return { kind: "known", value: placements };
}

/** The pids a pass found carrying `id`, whose parent does not: each is the root of what it started. */
function rootsCarrying(
  facts: ProcessFacts,
  request: { readonly id: string; readonly placements: Placements },
): number[] {
  const carriers = [...request.placements]
    .filter(([, placed]) => placed.scope === request.id)
    .map(([pid]) => pid);
  const carrying = new Set(carriers);
  return carriers.filter((pid) => {
    const fact = facts.fact(pid);
    return fact.kind === "known" && !carrying.has(fact.value.parent);
  });
}

/**
 * Every process of scope `id`: each one of the user's that carries the id, with what each root of them started, and
 * the members of the leader the daemon names while that leader is not proven elsewhere (the variable of a restricted
 * binary cannot be read on macOS, so a plain shell's leader is found only so). Unreadable when the pass was.
 */
function sweep(deps: SessionDeps, request: SweepRequest): Read<readonly number[]> {
  const { facts } = deps;
  let { placements } = request;
  if (placements === undefined) {
    const pass = userPlacements(facts, request.budget);
    if (pass.kind !== "known") {
      return pass;
    }
    placements = pass.value;
  }
  const roots = rootsCarrying(facts, { id: request.id, placements });
  if (
    request.leader !== undefined &&
    request.leader > 1 &&
    leaderPlacement(facts, { id: request.id, leader: request.leader }) !== "outside"
  ) {
    roots.push(request.leader);
  }
  const found = new Set<number>();
  for (const leader of roots) {
    const members = membersOf(deps, { containment: { id: request.id, leader }, budget: request.budget });
    if (members.kind === "known") {
      for (const pid of members.value.pids) {
        found.add(pid);
      }
    }
  }
  return { kind: "known", value: [...found].sort((left, right) => left - right) };
}

/** ContainmentMembership by evidence: the placement variable, the seat's terminal, descent from its leader. */
function createSessionMembership(deps: SessionDeps): ContainmentMembership {
  return {
    canLeave: true,
    members: (containment: ContainmentKey, budget: MemberBudget): Read<Members> => {
      const found = membersOf(deps, { containment, budget });
      if (found.kind === "absent") {
        return {
          kind: "unreadable",
          reason: `the leader ${containment.leader} of ${containment.id} is gone`,
        };
      }
      return found;
    },
    membership: (containment: ContainmentKey, pid: number): Membership => {
      if (pid === containment.leader) {
        return leaderPlacement(deps.facts, containment);
      }
      return memberPlacement(deps.facts, { containment, pid });
    },
  };
}

export type { Placements, SessionDeps, SweepRequest };
export { createSessionMembership, sweep, treeOf, userPlacements };
