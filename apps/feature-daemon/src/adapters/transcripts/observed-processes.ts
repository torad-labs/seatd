import type { ProcessFacts, Read } from "@seatd/host/process-facts.port";
import { type Visited, walkTree } from "@seatd/host/process-tree";
import type { ObservedProcess } from "./process-observation.types.ts";
import { knownValue } from "./process-reads.policy.ts";

/*
 * The processes a scan of a seat keeps (process-observation.adapter.ts, .dev/plans/macos-support, milestones 03 and
 * 10): each one's fact, threads and children, read once, within the scan's budgets, over the scope's members or, for a
 * seat with no scope, its leader's tree, walked by @seatd/host's one tree walk.
 */

/** The scan's budgets: processes, and their threads together. */
const MAX_PROCESSES = 64;
const MAX_TASKS = 256;

/** One process as the scan keeps it: its fact, its threads and its children, each read once. */
function topologyOf(facts: ProcessFacts, pid: number): Read<ObservedProcess> {
  const fact = facts.fact(pid);
  if (fact.kind !== "known") {
    return fact;
  }
  const tasks = facts.threads(pid);
  if (tasks.kind !== "known") {
    return tasks;
  }
  if (tasks.value.length === 0 || tasks.value.length > MAX_TASKS) {
    return { kind: "unreadable", reason: "process task budget exceeded" };
  }
  const children = facts.children(pid);
  if (children.kind !== "known") {
    return children;
  }
  const { start, run, cpuTicks, terminal } = fact.value;
  return {
    kind: "known",
    value: {
      pid,
      identity: start,
      run,
      cpuTicks,
      tty: terminal,
      hasTerminalInputWait: facts.hasTerminalInputWait(fact.value),
      tasks: tasks.value,
      children: children.value,
    },
  };
}

/** One process of the walk, as the scan keeps it, counted against the task budget. */
function visitCounting(
  facts: ProcessFacts,
  tasks: { count: number },
): (pid: number) => Read<Visited<ObservedProcess>> {
  return (pid: number): Read<Visited<ObservedProcess>> => {
    const current = knownValue(topologyOf(facts, pid));
    tasks.count += current.tasks.length;
    if (tasks.count > MAX_TASKS) {
      return { kind: "unreadable", reason: "task observation budget exceeded" };
    }
    return { kind: "known", value: { node: current, children: current.children } };
  };
}

function collectProcesses(
  facts: ProcessFacts,
  pending: number[],
  options: { readonly isTree: boolean; readonly deadline: number },
): readonly ObservedProcess[] {
  const tasks = { count: 0 };
  const visit = visitCounting(facts, tasks);
  if (options.isTree) {
    // The leader's tree, for a seat with no scope: the one walk @seatd/host keeps (process-tree.ts).
    const budget = { processes: MAX_PROCESSES, until: options.deadline, now: Date.now };
    const [root = 0] = pending;
    const walked = walkTree(root, { visit, budget });
    if (walked.kind === "known") {
      return walked.value;
    }
    if (tasks.count > MAX_TASKS) {
      throw new Error("task observation budget exceeded");
    }
    throw new Error("process observation budget exceeded");
  }
  if (pending.length > MAX_PROCESSES) {
    throw new Error("process observation budget exceeded");
  }
  return pending.map((pid) => {
    if (Date.now() > options.deadline) {
      throw new Error("process observation budget exceeded");
    }
    return knownValue(visit(pid)).node;
  });
}

export { collectProcesses, MAX_PROCESSES, topologyOf };
