import type { ProcessFacts } from "./process-facts.port.ts";
import { placementOf } from "./scope-variables.ts";

/*
 * What session containment leaves out of a scope though it carries the scope's id: the processes that are spared, which
 * were started by hand inside a seat, and what those started.
 */

/** The spared processes that carry a scope's id, by that id: each was itself started in that scope. */
function sparedByScope(
  facts: ProcessFacts,
  spared: ReadonlySet<number> | undefined,
): ReadonlyMap<string, ReadonlySet<number>> {
  const byScope = new Map<string, Set<number>>();
  for (const pid of spared ?? []) {
    const placement = placementOf(facts, pid);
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

export { sparedByScope, startedFrom };
