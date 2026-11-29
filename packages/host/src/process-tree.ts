import type { ProcessFacts, Read } from "./process-facts.port.ts";

/*
 * The walk of a process's tree (.dev/plans/macos-support, milestone 10), written once over ProcessFacts: the daemon's
 * observer walks a leader's tree for a seat with no scope, and session containment walks it to find a seat's
 * processes. It does no I/O of its own.
 */

/** How much one walk may cost. */
interface WalkBudget {
  /** Past this many processes the walk is unreadable, never a short list. */
  readonly processes: number;
  /** A clock time in ms, on `now`'s clock. Past it the walk is unreadable. */
  readonly until: number;
  now(): number;
}

/** One process as a walk read it: what the walker keeps of it, and its direct children. */
interface Visited<Node> {
  readonly node: Node;
  readonly children: readonly number[];
}

/**
 * Every process of the tree under `root`, `root` first, each read once by `visit` and in the order found. A process
 * that ended before it was read is left out, with its tree. A read the host refused, or a walk past its budget, makes
 * the walk unreadable.
 */
function walkTree<Node>(
  root: number,
  walk: { visit(pid: number): Read<Visited<Node>>; readonly budget: WalkBudget },
): Read<readonly Node[]> {
  const { visit, budget } = walk;
  const pending = [root];
  const seen = new Set(pending);
  const nodes: Node[] = [];
  for (const pid of pending) {
    if (seen.size > budget.processes || budget.now() > budget.until) {
      return { kind: "unreadable", reason: `the tree under ${root} runs past its budget` };
    }
    const visited = visit(pid);
    if (visited.kind === "unreadable") {
      return visited;
    }
    if (visited.kind === "known") {
      nodes.push(visited.value.node);
      for (const child of visited.value.children.filter((next) => !seen.has(next))) {
        seen.add(child);
        pending.push(child);
      }
    }
  }
  return { kind: "known", value: nodes };
}

/** `root` and every process descended from it, in the order found; none when it is gone. */
function descendantsOf(
  facts: ProcessFacts,
  request: { readonly root: number; readonly budget: WalkBudget },
): Read<readonly number[]> {
  return walkTree(request.root, {
    visit: (next: number): Read<Visited<number>> => {
      const children = facts.children(next);
      if (children.kind !== "known") {
        return children;
      }
      return { kind: "known", value: { node: next, children: children.value } };
    },
    budget: request.budget,
  });
}

export type { Visited, WalkBudget };
export { descendantsOf, walkTree };
