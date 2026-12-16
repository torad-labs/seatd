import type { ProcessFact, ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { type Visited, walkTree } from "@seatd/host/process-tree";
import type { ObservedProcess } from "./process-observation.types.ts";
import { knownValue } from "./process-reads.policy.ts";

/*
 * The processes a scan of a seat keeps (process-observation.adapter.ts, .dev/plans/macos-support, milestones 03 and
 * 10): each one's fact, threads and children, read once, within the scan's budgets, over the scope's members or, for a
 * seat with no scope, its leader's tree, walked by @seatd/host's one tree walk.
 *
 * A process's children are listed thread by thread (proc(5), task/<tid>/children), so reading them costs one file per
 * thread, and a harness runs dozens. A scope's members are every process in it, each naming its parent in the stat
 * line read anyway, so a scope's children are found among its members and no thread's list is read. Only a tree,
 * which has no member list, reads them.
 */

/** The scan's budgets: processes, their threads together, and the ms one read of them may take. */
const MAX_PROCESSES = 64;
const MAX_TASKS = 256;
const SCAN_MS = 50;

/** One process as the scan keeps it, before its children are known, and the parent its stat line names. */
interface OwnRead {
  readonly process: Omit<ObservedProcess, "children">;
  readonly parent: number;
}

/** What one process's fact, already read, and its threads say of it. */
function ownReadFrom(facts: ProcessFacts, fact: ProcessFact): Read<OwnRead> {
  const tasks = facts.threads(fact.pid);
  if (tasks.kind !== "known") {
    return tasks;
  }
  if (tasks.value.length === 0 || tasks.value.length > MAX_TASKS) {
    return { kind: "unreadable", reason: "process task budget exceeded" };
  }
  const { pid, start, run, cpuTicks, terminal, parent } = fact;
  const process = {
    pid,
    identity: start,
    run,
    cpuTicks,
    tty: terminal,
    hasTerminalInputWait: facts.hasTerminalInputWait(fact),
    tasks: tasks.value,
  };
  return { kind: "known", value: { process, parent } };
}

/** One process's fact and threads, its stat line read once; its children are not read. */
function ownReadOf(facts: ProcessFacts, pid: number): Read<OwnRead> {
  const fact = facts.fact(pid);
  if (fact.kind !== "known") {
    return fact;
  }
  return ownReadFrom(facts, fact.value);
}

/** One process as the scan keeps it, its children read from each of its threads' lists: a tree's walk. */
function topologyOf(facts: ProcessFacts, pid: number): Read<ObservedProcess> {
  const own = ownReadOf(facts, pid);
  if (own.kind !== "known") {
    return own;
  }
  const children = facts.children(pid);
  if (children.kind !== "known") {
    return children;
  }
  return { kind: "known", value: { ...own.value.process, children: children.value } };
}

/** A process of a scope and the parent its stat line names. */
interface Parentage {
  readonly pid: number;
  readonly parent: number;
}

/** Each of `kept` with its children among `scope`, the processes whose stat line names it their parent, in pid order. */
function withChildrenAmong(kept: readonly OwnRead[], scope: readonly Parentage[]): ObservedProcess[] {
  const sorted = scope.toSorted((left, right) => left.pid - right.pid);
  return kept.map((member) => ({
    ...member.process,
    children: sorted.filter((other) => other.parent === member.process.pid).map((other) => other.pid),
  }));
}

/** Counts each process's threads against the scan's budget, which a read past it makes unreadable. */
function countingTasks<Value>(
  tasks: { count: number },
  read: Read<Value>,
  threadsOf: (value: Value) => readonly string[],
): Read<Value> {
  if (read.kind !== "known") {
    return read;
  }
  tasks.count += threadsOf(read.value).length;
  if (tasks.count > MAX_TASKS) {
    return { kind: "unreadable", reason: "task observation budget exceeded" };
  }
  return read;
}

/** The leader's tree, for a seat with no scope: the one walk @seatd/host keeps (process-tree.ts). */
function walkedTree(facts: ProcessFacts, root: number, deadline: number): readonly ObservedProcess[] {
  const tasks = { count: 0 };
  const visit = (pid: number): Read<Visited<ObservedProcess>> => {
    const counted = knownValue(countingTasks(tasks, topologyOf(facts, pid), (each) => each.tasks));
    return { kind: "known", value: { node: counted, children: counted.children } };
  };
  const walked = walkTree(root, {
    visit,
    budget: { processes: MAX_PROCESSES, until: deadline, now: Date.now },
  });
  if (walked.kind === "known") {
    return walked.value;
  }
  // A thread past the task budget threw from the visit; what the walk itself refuses is its process budget or time.
  throw new Error("process observation budget exceeded");
}

/**
 * The scope's members, each read once. Where they are all of the scope (`scope` coverage) their children are found
 * among them; where a process can leave it (`tree` coverage, session containment) each one's threads list them, as a
 * child outside the members is still one the scan compares.
 */
function scopeMembers(
  facts: ProcessFacts,
  pids: readonly number[],
  options: { readonly deadline: number; readonly coverage: "scope" | "tree" },
): readonly ObservedProcess[] {
  if (pids.length > MAX_PROCESSES) {
    throw new Error("process observation budget exceeded");
  }
  const tasks = { count: 0 };
  const inTime = (): void => {
    if (Date.now() > options.deadline) {
      throw new Error("process observation budget exceeded");
    }
  };
  if (options.coverage === "tree") {
    return pids.map((pid) => {
      inTime();
      return knownValue(countingTasks(tasks, topologyOf(facts, pid), (each) => each.tasks));
    });
  }
  const members = pids.map((pid) => {
    inTime();
    return knownValue(countingTasks(tasks, ownReadOf(facts, pid), (own) => own.process.tasks));
  });
  return withChildrenAmong(
    members,
    members.map((member) => ({ pid: member.process.pid, parent: member.parent })),
  );
}

function collectProcesses(
  facts: ProcessFacts,
  pending: number[],
  options: { readonly isTree: boolean; readonly deadline: number; readonly coverage: "scope" | "tree" },
): readonly ObservedProcess[] {
  if (options.isTree) {
    const [root = 0] = pending;
    return walkedTree(facts, root, options.deadline);
  }
  return scopeMembers(facts, pending, options);
}

export { collectProcesses, MAX_PROCESSES, ownReadFrom, ownReadOf, SCAN_MS, topologyOf, withChildrenAmong };
