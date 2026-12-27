import { paths, possible, unsafeSuccess } from "./monitor-path.policy.ts";
import type { Controller, Exit, Shape, SpecMonitor } from "./program.types.ts";
import { isSuccessfulStop } from "./proof-events.policy.ts";

type Order = -1 | 0 | 1;

function compareText(left: string, right: string): Order {
  if (left < right) {
    return -1;
  }
  if (left > right) {
    return 1;
  }
  return 0;
}

function nextEventsFromExit(
  exit: Exit,
  outcomesByAction: ReadonlyMap<string, readonly string[]>,
): readonly string[] {
  switch (exit.kind) {
    case "emit":
      return [exit.port];
    case "request": {
      const outcomes = outcomesByAction.get(exit.action) ?? [];
      if (!exit.reply) {
        return outcomes;
      }
      const { accepted, wake } = exit.reply;
      return [
        ...outcomes.filter((event) => event !== accepted),
        ...nextEventsFromExit(wake, outcomesByAction),
      ];
    }
    case "awakeable":
      return [exit.port, ...nextEventsFromExit(exit.onExpire, outcomesByAction)];
    case "attach":
      return outcomesByAction.get(exit.port) ?? [exit.port];
    case "stop":
      return [];
    default:
      return [];
  }
}

interface Graph {
  readonly roots: readonly string[];
  readonly events: ReadonlyMap<string, Shape>;
  readonly controllers: Readonly<Record<string, Controller>>;
  readonly outcomesByAction: ReadonlyMap<string, readonly string[]>;
}
interface Position {
  readonly event: string;
  readonly states: readonly { state: string; isOpaque: boolean }[];
  readonly path: readonly string[];
  readonly history: ReadonlyMap<string, readonly string[]>;
}
interface Reachability {
  readonly entries: Map<string, readonly string[]>;
  readonly cold: Set<string>;
  readonly predecessors: Map<string, Set<string>>;
  readonly unpaid: Map<string, Set<string>>;
  readonly hotTerminals: string[];
  readonly hotSteps: Map<string, readonly string[]>;
}
const maxPositions = 16_384;
type Step = Position & { successors: readonly string[]; hasCost: boolean };

function link(graph: Reachability, from: string, to: string): void {
  const prior = graph.predecessors.get(to) ?? new Set<string>();
  prior.add(from);
  graph.predecessors.set(to, prior);
}

function recordTransition(
  monitor: SpecMonitor,
  graph: Reachability,
  node: Step,
  { state, target }: { state: string; target: string },
): readonly string[] {
  const reached = JSON.stringify([node.event, state, target]);
  const origin = JSON.stringify([node.event, state]);
  link(graph, origin, reached);
  if (monitor.states[target]?.kind === "cold") {
    graph.cold.add(reached);
  }
  let path = node.history.get(state) ?? [state];
  if (state !== target) {
    path = [...path, node.event, target];
  }
  if ((state !== target || node.event === "program.started") && !graph.entries.has(reached)) {
    graph.entries.set(reached, path);
  }
  const isHot = monitor.states[target]?.kind === "hot";
  if (node.successors.length === 0 && isHot) {
    graph.hotTerminals.push(node.path.join(" → "));
  }
  const isUnpaid = !node.hasCost && monitor.states[state]?.kind === "hot";
  recordSuccessors(graph, node, { origin, target, reached, isHot, isUnpaid });
  return path;
}
function recordSuccessors(
  graph: Reachability,
  node: Step,
  {
    origin,
    target,
    reached,
    isHot,
    isUnpaid,
  }: { origin: string; target: string; reached: string; isHot: boolean; isUnpaid: boolean },
): void {
  for (const event of node.successors) {
    const next = JSON.stringify([event, target]);
    link(graph, reached, next);
    if (isHot) {
      graph.hotSteps.set(next, [...node.path, event]);
      if (isUnpaid) {
        const successors = graph.unpaid.get(origin) ?? new Set<string>();
        successors.add(next);
        graph.unpaid.set(origin, successors);
      }
    }
  }
}

function follow(
  monitor: SpecMonitor,
  node: Step,
  facts: ReadonlyMap<string, boolean>,
  graph: Reachability,
): Position {
  const history = new Map<string, readonly string[]>();
  const next = new Map<string, boolean>();
  for (const { state, isOpaque } of node.states) {
    for (const transition of possible(monitor, state, { event: node.event, facts })) {
      const target = transition.state;
      const path = recordTransition(monitor, graph, node, { state, target });
      if (!history.has(target)) {
        history.set(target, path);
      }
      next.set(target, (next.get(target) ?? true) && (isOpaque || transition.isOpaque));
    }
  }
  const states = [...next]
    .toSorted(([a], [b]) => compareText(a, b))
    .map(([state, isOpaque]) => ({ state, isOpaque }));
  return { ...node, states, history };
}

function hotTrap(monitor: SpecMonitor, graph: Reachability): void {
  const { cold } = graph;
  for (const target of cold) {
    for (const before of graph.predecessors.get(target) ?? []) {
      cold.add(before);
    }
  }
  for (const [state, path] of graph.entries) {
    if (!cold.has(state)) {
      throw new Error(`HOT_TRAP: ${monitor.name}: ${path.join(" → ")} → no produced path to cold`);
    }
  }
}

/** Check every successor, not just the first arm that can reach a cold state.
 * Only requests and attachments spend a non-renewable execution allowance. */
function checkHotPaths(monitor: SpecMonitor, reach: Reachability): void {
  const [terminal] = reach.hotTerminals;
  if (terminal !== undefined) {
    throw new Error(`HOT_TRAP: ${monitor.name}: ${terminal} → unresolved hot branch`);
  }
  const remaining = new Set(reach.hotSteps.keys());
  for (const [node, trace] of reach.hotSteps) {
    if (!reach.cold.has(node)) {
      throw new Error(`HOT_TRAP: ${monitor.name}: ${trace.join(" → ")} → unresolved hot branch`);
    }
  }
  for (let before = -1; before !== remaining.size; ) {
    before = remaining.size;
    for (const key of remaining) {
      const outgoing = reach.unpaid.get(key);
      if (!(outgoing && [...outgoing].some((next) => remaining.has(next)))) {
        remaining.delete(key);
      }
    }
  }
  for (const node of remaining) {
    throw new Error(
      `HOT_TRAP: ${monitor.name}: ${reach.hotSteps.get(node)?.join(" → ")} → unbounded hot cycle`,
    );
  }
}

function spendsAllowance(exit: Exit): boolean {
  return exit.kind === "request" || exit.kind === "attach";
}

function expand(
  monitor: SpecMonitor,
  graph: Graph,
  node: Position,
  { reach, queue }: { reach: Reachability; queue: Position[] },
): string | undefined {
  let failure: string | undefined;
  const rule = graph.controllers[node.event];
  if (!rule) {
    return;
  }
  // A bounded failure expiry ends the wait without claiming a cold success.
  // The awakeable's producer and every ordinary outcome are still checked.
  const branches = paths(rule.intent, graph.events.get(node.event) ?? {}).filter(
    ({ exit, hasExpired }) =>
      !(hasExpired === true && exit.kind === "stop" && exit.disposition === "failure"),
  );
  for (const { exit, facts } of branches) {
    const events = [...nextEventsFromExit(exit, graph.outcomesByAction)];
    if (node.event === "program.started" && exit.kind !== "stop") {
      events.push(...graph.roots.slice(1));
    }
    const after = follow(
      monitor,
      { ...node, successors: events, hasCost: spendsAllowance(exit) },
      facts,
      reach,
    );
    if (isSuccessfulStop(exit)) {
      const issue = unsafeSuccess(monitor, after.states);
      if (issue !== undefined) {
        failure ??= `UNSEALED_CUT: ${node.path.join(" → ")} → stop(${exit.disposition}) while monitor ${monitor.name} is ${issue}`;
      }
    }
    for (const event of events) {
      queue.push({ ...after, event, path: [...node.path, event] });
    }
  }
  return failure;
}

/** Synchronize the controller and observer: a producer on another branch or before entry cannot cool a hot state. */
function checkMonitor(monitor: SpecMonitor, graph: Graph): void {
  const { initial } = monitor;
  const history = new Map([[initial, [initial]]]);
  const reach: Reachability = {
    entries: new Map(),
    predecessors: new Map(),
    cold: new Set(),
    hotTerminals: [],
    hotSteps: new Map(),
    unpaid: new Map(),
  };
  const queue: Position[] = [
    {
      event: "program.started",
      states: [{ state: initial, isOpaque: false }],
      path: ["program.started"],
      history,
    },
  ];
  const seen = new Set<string>();
  let failure: string | undefined;
  for (const node of queue) {
    const key = JSON.stringify([node.event, node.states]);
    if (!seen.has(key)) {
      seen.add(key);
      if (seen.size > maxPositions) {
        throw new Error(`MONITOR_UNKNOWN: ${monitor.name} → ${node.event}`);
      }
      const issue = expand(monitor, graph, node, { reach, queue });
      failure ??= issue;
    }
  }
  hotTrap(monitor, reach);
  if (failure !== undefined) {
    throw new Error(failure);
  }
  checkHotPaths(monitor, reach);
}

function checkUnsealedCut(monitors: readonly SpecMonitor[], graph: Graph): void {
  for (const monitor of monitors) {
    checkMonitor(monitor, graph);
  }
}

export { checkUnsealedCut, compareText };
