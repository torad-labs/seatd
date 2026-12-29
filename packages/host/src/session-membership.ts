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

/** What a pass over the user's processes reads the host through, and the processes that are in no scope. */
interface SweepDeps extends SessionDeps {
  /**
   * The processes that are no scope's whatever they carry, by pid: the daemon and its terminal holder, either of which
   * carries a seat's id when it was started by hand inside that seat. What they started is not the seat's either: no
   * walk goes below one, and what inherited the id from one is left out.
   */
  readonly spared?: ReadonlySet<number> | undefined;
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

/** The spared processes that carry a scope's id, by that id: each was itself started in that scope. */
function sparedByScope(deps: SweepDeps): ReadonlyMap<string, ReadonlySet<number>> {
  const byScope = new Map<string, Set<number>>();
  for (const pid of deps.spared ?? []) {
    const placement = placementOf(deps.facts, pid);
    if (placement.kind === "known" && placement.value.scope !== undefined) {
      const started = byScope.get(placement.value.scope) ?? new Set<number>();
      byScope.set(placement.value.scope, started.add(pid));
    }
  }
  return byScope;
}

/** A process's parent, or 0 when the process is gone or unread. */
function parentOf(facts: ProcessFacts, pid: number): number {
  const fact = facts.fact(pid);
  if (fact.kind !== "known") {
    return 0;
  }
  return fact.value.parent;
}

/**
 * Answers whether a process is one of `tops` or was started below one, by its parents up to the first that is gone or
 * unread. It keeps what it found of each process on the way, so one pass reads no process's parent twice.
 */
function startedFrom(facts: ProcessFacts, tops: ReadonlySet<number> | undefined): (pid: number) => boolean {
  const found = new Map<number, boolean>();
  return (pid: number): boolean => {
    if (tops === undefined) {
      return false;
    }
    const walked: number[] = [];
    let at = pid;
    while (at > 1 && !tops.has(at) && !found.has(at)) {
      walked.push(at);
      // Until the walk's end says otherwise, which also ends a walk that comes round to itself.
      found.set(at, false);
      at = parentOf(facts, at);
    }
    const isFromTops = tops.has(at) || found.get(at) === true;
    if (isFromTops) {
      for (const below of walked) {
        found.set(below, true);
      }
    }
    return isFromTops;
  };
}

/**
 * The leader, when the containment may hold it: alive, not spared, and placed here or where its environment cannot be
 * read (a restricted binary on macOS). A leader whose environment was read and does not name this scope is not its
 * leader.
 */
function rootOf(deps: SweepDeps, containment: ContainmentKey): Read<ProcessFact> {
  const { facts, spared } = deps;
  if (spared?.has(containment.leader) === true) {
    return { kind: "absent" };
  }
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

/**
 * One process of the leader's tree, kept unless it is spared or carries the id of a scope other than `id`: its tree
 * goes with it. With no `id`, what it carries is not asked.
 */
function visitOf(deps: SweepDeps, id: string | undefined): (pid: number) => Read<Visited<number>> {
  const { facts, spared } = deps;
  return (pid: number): Read<Visited<number>> => {
    if (spared?.has(pid) === true || (id !== undefined && !isOurs(facts, { id, pid }))) {
      return { kind: "absent" };
    }
    const children = facts.children(pid);
    if (children.kind !== "known") {
      return children;
    }
    return { kind: "known", value: { node: pid, children: children.value } };
  };
}

/**
 * What of the tree under `root` could be read, less any subtree whose top is spared or carries another scope's id: what
 * is in scope `id`, or with no `id` all of the tree but what is spared. A process whose children the host refuses to
 * show, as macOS does another user's (a `sudo` in the seat), is kept without them, and the walk ends where its budget
 * does, so every process it names was reached by descent.
 */
function treeOf(
  deps: SweepDeps,
  request: { readonly id: string | undefined; readonly root: number; readonly budget: MemberBudget },
): readonly number[] {
  const visit = visitOf(deps, request.id);
  const pending = new Set([request.root]);
  const tree: number[] = [];
  for (const pid of pending) {
    if (tree.length === request.budget.processes) {
      break;
    }
    const visited = visit(pid);
    if (visited.kind !== "absent") {
      tree.push(pid);
    }
    if (visited.kind === "known") {
      for (const child of visited.value.children) {
        pending.add(child);
      }
    }
  }
  return tree;
}

/** Whether a process carries no other scope's id. */
function isOurs(facts: ProcessFacts, request: { readonly id: string; readonly pid: number }): boolean {
  const placement = placementOf(facts, request.pid);
  return !(
    placement.kind === "known" &&
    placement.value.scope !== undefined &&
    placement.value.scope !== request.id
  );
}

/**
 * The processes on the seat's own terminal that are not another scope's, nor spared, nor started below a spared process
 * that was started in this scope; none when it has no terminal. Unreadable, before any of them is read, when the tree
 * and the terminal together hold more processes than the budget.
 */
function matesOf(
  deps: SweepDeps,
  request: {
    readonly containment: ContainmentKey;
    readonly leader: ProcessFact;
    readonly tree: readonly number[];
    readonly budget: MemberBudget;
  },
): Read<readonly number[]> {
  const { facts, spared } = deps;
  const { containment, tree, budget } = request;
  const terminal = ownTerminalOf(request.leader);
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
  const isFromSpared = startedFrom(facts, sparedByScope(deps).get(containment.id));
  return {
    kind: "known",
    value: onTerminal.value.filter(
      (pid) => spared?.has(pid) !== true && isOurs(facts, { id: containment.id, pid }) && !isFromSpared(pid),
    ),
  };
}

/**
 * The leader, every process on its own terminal and every descendant, less any that is spared or carries another scope's
 * id.
 */
function membersOf(
  deps: SweepDeps,
  request: { readonly containment: ContainmentKey; readonly budget: MemberBudget },
): Found {
  const { containment, budget } = request;
  const root = rootOf(deps, containment);
  if (root.kind !== "known") {
    return root;
  }
  const tree = walkTree(containment.leader, { visit: visitOf(deps, containment.id), budget });
  if (tree.kind !== "known") {
    return tree;
  }
  const mates = matesOf(deps, { containment, leader: root.value, tree: tree.value, budget });
  if (mates.kind !== "known") {
    return mates;
  }
  const pids = [...new Set([...tree.value, ...mates.value])].sort((left, right) => left - right);
  return { kind: "known", value: { mark: `${root.value.pid}:${root.value.start}`, pids } };
}

/**
 * Every process of the user whose environment could be read, by where it says it was placed, less each one that only
 * inherited its scope from a spared process: the spared process itself, and what it started without a scope of its own.
 */
function userPlacements(deps: SweepDeps): Read<Placements> {
  const { facts } = deps;
  const pids = facts.ofUser();
  if (pids.kind !== "known") {
    return pids;
  }
  const placements = new Map<number, Placement>();
  for (const pid of pids.value) {
    const placement = placementOf(facts, pid);
    if (placement.kind === "known") {
      placements.set(pid, placement.value);
    }
  }
  const fromSpared = new Map(
    [...sparedByScope(deps)].map(([scope, tops]) => [scope, startedFrom(facts, tops)]),
  );
  for (const [pid, { scope }] of placements) {
    if (scope !== undefined && fromSpared.get(scope)?.(pid) === true) {
      placements.delete(pid);
    }
  }
  return { kind: "known", value: placements };
}

/**
 * What a sweep takes under one root of a scope: what could be read of its tree, and the processes on its own terminal
 * where they could be listed; nothing when the root is not the scope's.
 */
function reachedFrom(
  deps: SweepDeps,
  request: { readonly containment: ContainmentKey; readonly budget: MemberBudget },
): readonly number[] {
  const { containment, budget } = request;
  const root = rootOf(deps, containment);
  if (root.kind !== "known") {
    return [];
  }
  const tree = treeOf(deps, { id: containment.id, root: containment.leader, budget });
  const mates = matesOf(deps, { containment, leader: root.value, tree, budget });
  if (mates.kind !== "known") {
    return tree;
  }
  return [...tree, ...mates.value];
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
 * binary cannot be read on macOS, so a plain shell's leader is found only so). A tree that could not all be read gives
 * what could be, so a stop and a group's reading take that much of it. Unreadable when the pass was.
 */
function sweep(deps: SweepDeps, request: SweepRequest): Read<readonly number[]> {
  const { facts } = deps;
  let { placements } = request;
  if (placements === undefined) {
    const pass = userPlacements(deps);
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
    const containment = { id: request.id, leader };
    for (const pid of reachedFrom(deps, { containment, budget: request.budget })) {
      found.add(pid);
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

export type { Placements, SessionDeps, SweepDeps, SweepRequest };
export { createSessionMembership, sweep, treeOf, userPlacements };
