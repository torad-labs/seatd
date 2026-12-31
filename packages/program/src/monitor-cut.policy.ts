import { compareKey } from "./field-schema.policy.ts";
import { paths, possible, unsafeSuccess } from "./monitor-path.policy.ts";
import type { Contract, Controller, Exit, Shape, SpecMonitor } from "./program.types.ts";
import { directEvents, isSuccessfulStop } from "./proof-events.policy.ts";

interface Graph {
  readonly roots: readonly string[];
  readonly events: ReadonlyMap<string, Shape>;
  readonly controllers: Readonly<Record<string, Controller>>;
  readonly contract: Contract;
}
interface Position {
  readonly event: string;
  readonly isExpiry: boolean;
  readonly states: readonly { state: string; isOpaque: boolean }[];
  readonly path: readonly string[];
  readonly history: ReadonlyMap<string, readonly string[]>;
}
interface Reachability {
  readonly entries: Map<string, readonly string[]>;
  readonly cold: Set<string>;
  readonly resolved: Set<string>;
  readonly predecessors: Map<string, Set<string>>;
  readonly unpaid: Map<string, Set<string>>;
  readonly hotTerminals: string[];
  readonly hotWaits: Map<string, readonly string[]>;
  readonly hotSteps: Map<string, readonly string[]>;
}
const maxPositions = 16_384;
type Step = Position & {
  successors: readonly string[];
  waitPort: string | undefined;
  hasCost: boolean;
  isExpiryRoute: boolean;
  isFailureAbort: boolean;
};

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
  const reached = JSON.stringify([node.event, state, target, node.isExpiry]);
  const origin = JSON.stringify([node.event, state, node.isExpiry]);
  link(graph, origin, reached);
  if (monitor.states[target]?.kind === "cold") {
    graph.cold.add(reached);
    graph.resolved.add(reached);
  } else if (node.isFailureAbort) {
    graph.resolved.add(reached);
  }
  let path = node.history.get(state) ?? [state];
  if (state !== target) {
    path = [...path, node.event, target];
  }
  if ((state !== target || node.event === "program.started") && !graph.entries.has(reached)) {
    graph.entries.set(reached, path);
  }
  const isHot = monitor.states[target]?.kind === "hot";
  if (node.successors.length === 0 && isHot && !node.isFailureAbort) {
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
    const next = JSON.stringify([event, target, node.isExpiryRoute]);
    link(graph, reached, next);
    if (isHot) {
      const trace = [...node.path, event];
      graph.hotSteps.set(next, trace);
      if (node.waitPort === event) {
        graph.hotWaits.set(next, trace);
      }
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
    .toSorted(([a], [b]) => compareKey(a, b))
    .map(([state, isOpaque]) => ({ state, isOpaque }));
  return { ...node, states, history };
}

function propagate(targets: Set<string>, predecessors: ReadonlyMap<string, ReadonlySet<string>>): void {
  for (const target of targets) {
    for (const before of predecessors.get(target) ?? []) {
      targets.add(before);
    }
  }
}

function hotTrap(monitor: SpecMonitor, graph: Reachability): void {
  propagate(graph.cold, graph.predecessors);
  propagate(graph.resolved, graph.predecessors);
  // A hot success still needs a real path to cold; an abort alone cannot certify it.
  let destinations = graph.resolved;
  if (graph.hotTerminals.length > 0) {
    destinations = graph.cold;
  }
  for (const [state, path] of graph.entries) {
    if (!destinations.has(state)) {
      throw new Error(`HOT_TRAP: ${monitor.name}: ${path.join(" → ")} → no produced path to cold`);
    }
  }
}

/** Check every successor, not just the first arm that can reach a cold state.
 * Explicit failure aborts discharge an error branch without letting a hot state settle in success,
 * park in a waiting dead-end with no path to cold, or loop in an unbounded unpaid hot cycle. */
function checkHotPaths(monitor: SpecMonitor, reach: Reachability): void {
  const [terminal] = reach.hotTerminals;
  if (terminal !== undefined) {
    throw new Error(`HOT_TRAP: ${monitor.name}: ${terminal} → unresolved hot branch`);
  }
  for (const [node, trace] of reach.hotWaits) {
    if (!reach.cold.has(node)) {
      throw new Error(`HOT_TRAP: ${monitor.name}: ${trace.join(" → ")} → unresolved hot branch`);
    }
  }
  const remaining = new Set(reach.hotSteps.keys());
  for (const [node, trace] of reach.hotSteps) {
    if (!reach.resolved.has(node)) {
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

function waitPortOf(exit: Exit): string | undefined {
  if (exit.kind === "awakeable" && exit.isTimer !== true) {
    return exit.port;
  }
  if (exit.kind === "request" && exit.reply !== undefined) {
    return exit.reply.wake.port;
  }
  return undefined;
}

function expiryRoute(node: Position, exit: Exit, hasExpired: boolean | undefined): boolean {
  return (
    hasExpired === true ||
    (node.isExpiry && exit.kind !== "awakeable" && !(exit.kind === "request" && exit.reply))
  );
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
  // Expiry is a distinct path, never an extra unpaid edge of the normal wake.
  const branches = paths(rule.intent, graph.events.get(node.event) ?? {});
  for (const { exit, facts, hasExpired, hasCost } of branches) {
    const isExpiryRoute = expiryRoute(node, exit, hasExpired);
    const events = directEvents(exit, graph.contract);
    if (node.event === "program.started" && exit.kind !== "stop") {
      events.push(...graph.roots.slice(1));
    }
    const after = follow(
      monitor,
      {
        ...node,
        successors: events,
        waitPort: waitPortOf(exit),
        hasCost: hasCost === true || spendsAllowance(exit),
        isExpiryRoute,
        isFailureAbort: exit.kind === "stop" && !isSuccessfulStop(exit),
      },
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
      queue.push({ ...after, event, isExpiry: isExpiryRoute, path: [...node.path, event] });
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
    resolved: new Set(),
    hotTerminals: [],
    hotWaits: new Map(),
    hotSteps: new Map(),
    unpaid: new Map(),
  };
  const queue: Position[] = [
    {
      event: "program.started",
      isExpiry: false,
      states: [{ state: initial, isOpaque: false }],
      path: ["program.started"],
      history,
    },
  ];
  const seen = new Set<string>();
  let failure: string | undefined;
  for (const node of queue) {
    const key = JSON.stringify([node.event, node.states, node.isExpiry]);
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

export { checkUnsealedCut };
