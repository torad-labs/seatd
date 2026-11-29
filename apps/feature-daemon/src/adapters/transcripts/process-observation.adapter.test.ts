import { describe, expect, test } from "bun:test";
import {
  type ContainmentMembershipMemory,
  createContainmentMembershipMemory,
} from "@seatd/host/containment-membership.memory";
import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import {
  createProcessFactsMemory,
  type MemoryProcess,
  type ProcessFactsMemory,
} from "@seatd/host/process-facts.memory";
import type { ProcessFact, ProcessFacts } from "@seatd/host/process-facts.port";
import { parseProcessStart } from "@seatd/host/process-start";
import {
  createProcessObserver,
  type ProcessObserver,
  type ProcessOwner,
} from "./process-observation.adapter.ts";

/*
 * The observation core over a scripted process table and a scripted scope (.dev/plans/macos-support, milestone 03):
 * what a seat's processes are, every budget, every change during a read, the cache, and a lineage's proofs. What the
 * host itself answers is the contract suites' to state.
 */

const SCOPE = "seatd-spawn-observed-0001.scope";
const INIT = 1;
const LEADER = 100;
const CHILD = 101;
const DETACHED = 200;
const FIRST_START = 5000;
/** The scan's budgets (process-observation.adapter.ts): processes in a scope or a tree, and their threads together. */
const SCAN_PROCESS_BUDGET = 64;
const SCAN_THREAD_BUDGET = 256;
const OWNER_CHURN = 300;
const LATER_TICKS = 9;
/** Time enough for the test's own read of the scope's mark. */
const MARK_READ_MS = 1000;

/** A scripted process: its parent, its start when not the table's own for it, and what else it holds. */
type Holding = MemoryProcess & { readonly parent: number; readonly start?: number };

interface World {
  readonly facts: ProcessFactsMemory;
  readonly membership: ContainmentMembershipMemory;
  readonly observer: ProcessObserver;
  /** Puts a sleeping process under `parent`, with whatever else it holds. */
  put(pid: number, holds: Holding): void;
}

function factOf(pid: number, options: { readonly parent: number; readonly start: number }): ProcessFact {
  const start = parseProcessStart(String(options.start));
  if (start === undefined) {
    throw new Error(`no start ${options.start}`);
  }
  return {
    pid,
    start,
    parent: options.parent,
    group: pid,
    terminal: 0,
    foregroundGroup: 0,
    run: "sleeping",
    cpuTicks: 0,
    command: "process",
  };
}

/** A table with a leader, its child and a process the leader did not start, and a scope that holds all three. */
function world(
  edges: {
    facts?(facts: ProcessFactsMemory): ProcessFacts;
    membership?(membership: ContainmentMembershipMemory): ContainmentMembership;
  } = {},
): World {
  const facts = createProcessFactsMemory();
  const membership = createContainmentMembershipMemory();
  const put = (pid: number, holds: Holding): void =>
    facts.put(factOf(pid, { parent: holds.parent, start: holds.start ?? FIRST_START + pid }), holds);
  put(INIT, { parent: 0 });
  put(LEADER, { parent: INIT });
  put(CHILD, { parent: LEADER });
  put(DETACHED, { parent: INIT });
  membership.place(SCOPE, [LEADER, CHILD, DETACHED]);
  const observer = createProcessObserver({
    facts: edges.facts?.(facts) ?? facts,
    membership: edges.membership?.(membership) ?? membership,
  });
  return { facts, membership, observer, put };
}

const scoped: ProcessOwner = { pid: LEADER, scope: SCOPE };
const unscoped: ProcessOwner = { pid: LEADER };

function pidsOf(observation: ReturnType<ProcessObserver["observe"]>): readonly number[] {
  if (observation.kind !== "known") {
    throw new Error(observation.reason);
  }
  return observation.processes.map((process) => process.pid);
}

function coverageTests(): void {
  test("a seat's scope holds a process outside its leader's tree; a seat without one reads only the tree", () => {
    const { observer, membership } = world();
    const inScope = observer.observe(scoped, { isFresh: true });
    expect(inScope).toMatchObject({ kind: "known", coverage: "scope" });
    expect(pidsOf(inScope)).toEqual([LEADER, CHILD, DETACHED]);
    const mark = membership.members(
      { id: SCOPE, leader: LEADER },
      { processes: SCAN_PROCESS_BUDGET, until: Date.now() + MARK_READ_MS },
    );
    expect(
      inScope.kind === "known" && mark.kind === "known" && inScope.scopeIdentity === mark.value.mark,
    ).toBe(true);
    const tree = observer.observe(unscoped, { isFresh: true });
    expect(tree).toMatchObject({ kind: "known", coverage: "tree", scopeIdentity: undefined });
    expect(pidsOf(tree)).toEqual([LEADER, CHILD]);
  });

  test("where a process can leave its seat's scope, the scope's members read as a tree, never the complete scope", () => {
    const { observer } = world({
      membership: (membership: ContainmentMembershipMemory): ContainmentMembership => ({
        ...membership,
        canLeave: true,
      }),
    });
    const observation = observer.observe(scoped, { isFresh: true });
    // Revalidated first: a matcher in toMatchObject can take the place of what it matched.
    expect(observer.revalidate(scoped, observation)).toBe(true);
    expect(pidsOf(observation)).toEqual([LEADER, CHILD, DETACHED]);
    expect(observation.kind === "known" && [observation.coverage, typeof observation.scopeIdentity]).toEqual([
      "tree",
      "string",
    ]);
  });

  test("a shared service group is never a seat's scope, and a scope that does not hold its leader is unknown", () => {
    const { observer, membership } = world();
    expect(observer.observe({ pid: LEADER, scope: "seatd-holder.service" })).toMatchObject({
      kind: "unknown",
      reason: "the requested group is not a unique seat scope",
    });
    membership.place(SCOPE, [CHILD, DETACHED]);
    expect(observer.observe(scoped, { isFresh: true }).kind).toBe("unknown");
    membership.end(SCOPE);
    expect(observer.observe(scoped, { isFresh: true }).kind).toBe("unknown");
  });

  test("a process the host proves reading its terminal is observed waiting for input, and no other", () => {
    const { observer, put } = world();
    put(LEADER, { parent: INIT, isReadingTerminal: true });
    const observation = observer.observe(unscoped, { isFresh: true });
    expect(observation).toMatchObject({
      kind: "known",
      processes: [
        { pid: LEADER, hasTerminalInputWait: true },
        { pid: CHILD, hasTerminalInputWait: false },
      ],
    });
  });
}

function budgetTests(): void {
  test("more than 64 processes in a scope or a tree, or more than 256 threads, is unknown", () => {
    const crowded = world();
    const many = Array.from({ length: SCAN_PROCESS_BUDGET }, (_, index) => DETACHED + 1 + index);
    for (const pid of many) {
      crowded.put(pid, { parent: LEADER });
    }
    crowded.membership.place(SCOPE, [LEADER, ...many]);
    expect(crowded.observer.observe(scoped, { isFresh: true }).kind).toBe("unknown");
    expect(crowded.observer.observe(unscoped, { isFresh: true })).toMatchObject({
      kind: "unknown",
      reason: "process observation budget exceeded",
    });
    const threaded = world();
    const threads = Array.from({ length: SCAN_THREAD_BUDGET }, (_, index) => `${LEADER}-${index}`);
    threaded.put(LEADER, { parent: INIT, threads });
    expect(threaded.observer.observe(unscoped, { isFresh: true })).toMatchObject({
      kind: "unknown",
      reason: "task observation budget exceeded",
    });
  });

  for (const { isReadByThread, kind, written } of [
    { isReadByThread: true, kind: "unknown", written: "unknown" },
    { isReadByThread: false, kind: "known", written: "complete" },
  ] as const) {
    test(`a process whose threads change between the two reads is ${kind} where reading by thread is ${isReadByThread}`, () => {
      let reads = 0;
      const { observer } = world({
        facts: (facts: ProcessFactsMemory): ProcessFacts => ({
          ...facts,
          isReadByThread,
          threads: (pid: number) => {
            reads += 1;
            if (pid === CHILD) {
              return { kind: "known", value: [String(reads)] };
            }
            return facts.threads(pid);
          },
        }),
      });
      expect(observer.observe(scoped, { isFresh: true }).kind).toBe(kind);
      expect(observer.writers(scoped, { isFresh: true }).kind).toBe(written);
    });
  }
}

function cacheTests(): void {
  test("a snapshot is answered again for a moment, and a fresh read reads the host again", () => {
    const { observer, facts } = world();
    const first = observer.observe(scoped, { isFresh: true });
    facts.put({ ...factOf(CHILD, { parent: LEADER, start: FIRST_START + CHILD }), cpuTicks: LATER_TICKS });
    expect(observer.observe(scoped)).toBe(first);
    expect(observer.observe(scoped, { isFresh: true })).toMatchObject({
      kind: "known",
      processes: [{ pid: LEADER }, { pid: CHILD, cpuTicks: LATER_TICKS }, { pid: DETACHED }],
    });
  });

  test("a cached snapshot cannot survive a change of its scope's members or its leader's replacement", () => {
    const { observer, membership, put } = world();
    const before = observer.observe(scoped, { isFresh: true });
    expect(before.kind).toBe("known");
    for (let index = 0; index < OWNER_CHURN; index += 1) {
      observer.observe({ ...scoped, startedAtMs: index + 1 }, { isFresh: true });
    }
    membership.place(SCOPE, [LEADER, CHILD]);
    expect(observer.revalidate(scoped, before)).toBe(false);
    membership.place(SCOPE, [LEADER, CHILD, DETACHED]);
    expect(observer.revalidate(scoped, before)).toBe(true);
    put(LEADER, { parent: INIT, start: FIRST_START });
    expect(observer.revalidate(scoped, before)).toBe(false);
    expect(observer.observe(scoped, { isFresh: true })).toMatchObject({
      kind: "unknown",
      reason: "the leader process identity changed",
    });
  });
}

describe("the process observer", () => {
  coverageTests();
  budgetTests();
  cacheTests();
});
