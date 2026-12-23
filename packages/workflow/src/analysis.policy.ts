import {
  authorize,
  branchOutcome,
  commitMember,
  type Fact,
  type Facts,
  publish,
  results,
} from "./facts.policy.ts";
import type { Demand, ForkNode, WorkflowEdge, WorkflowNode, WorkflowPlan } from "./plan.types.ts";
import { reject } from "./schema.policy.ts";
import { at, joined, sessionNames } from "./structure.policy.ts";
import { verifierFor } from "./verified-output.policy.ts";

interface State {
  readonly id: string;
  readonly facts: Facts;
  readonly trace: readonly string[];
  readonly traversed: ReadonlySet<string>;
}

interface Outcome {
  readonly fact: Fact;
  readonly trace: readonly string[];
}

interface Analysis {
  readonly names: Map<string, readonly string[]>;
  readonly exits: Outcome[];
  sessions: number;
  slots: number;
  escalations: number;
}

function empty(): Analysis {
  return { names: new Map(), sessions: 0, slots: 0, escalations: 0, exits: [] };
}

function usage(summary: Analysis, node: WorkflowNode, trace: readonly string[]): void {
  const sessions = sessionNames(node);
  for (const name of sessions) {
    summary.names.set(name, trace);
  }
  if (sessions.length > 0) {
    summary.sessions = Math.max(summary.sessions, 1);
    summary.slots = Math.max(summary.slots, 1);
  }
  if (node.kind === "decide" || node.kind === "human") {
    summary.escalations = Math.max(summary.escalations, 1);
  }
}

/** Each arm can wait independently. A session used on any reachable path in both arms can overlap. */
function simultaneous(summary: Analysis, arms: readonly Analysis[]): void {
  const combined = empty();
  for (const arm of arms) {
    combined.sessions += arm.sessions;
    combined.slots += arm.slots;
    combined.escalations += arm.escalations;
    for (const [name, path] of arm.names) {
      const other = combined.names.get(name);
      if (other !== undefined) {
        reject("concurrency", `Concurrent uses of session ${name}`, [...other, "in parallel", ...path]);
      }
      combined.names.set(name, path);
      summary.names.set(name, path);
    }
  }
  summary.sessions = Math.max(summary.sessions, combined.sessions);
  summary.slots = Math.max(summary.slots, combined.slots);
  summary.escalations = Math.max(summary.escalations, combined.escalations);
}

/** A join publishes only its final members. After checking the entire arm (including
 * resource use), keep one witness for each observable fact before forming products. */
function distinctExits(arm: Analysis): Outcome[] {
  const witnesses = new Map<string, Outcome>();
  for (const exit of arm.exits) {
    const key = JSON.stringify(exit.fact);
    if (!witnesses.has(key)) {
      witnesses.set(key, exit);
    }
  }
  return [...witnesses.values()];
}

function choices(arms: readonly Analysis[], mode: "all" | "any"): Outcome[][] {
  if (mode === "any") {
    return arms.flatMap((arm) => distinctExits(arm).map((exit) => [exit]));
  }
  let sets: Outcome[][] = [[]];
  for (const arm of arms) {
    const exits = distinctExits(arm);
    sets = sets.flatMap((set) => exits.map((exit) => [...set, exit]));
  }
  return sets;
}

/** Counter abstraction: a fresh edge cannot exhaust. Once traversed, consider either continuation
 * until the fixed point, independently of the numeric limit. This over-approximates iterations,
 * without unrolling a user-controlled budget or missing a stale version in a later iteration. */
function successors(state: State, edge: WorkflowEdge): State[] {
  if (edge.max === undefined || edge.exhausted === undefined) {
    return [{ ...state, id: edge.target }];
  }
  const key = JSON.stringify([state.id, edge.outcome]);
  const normal = { ...state, id: edge.target, traversed: new Set(state.traversed).add(key) };
  if (!state.traversed.has(key)) {
    return [normal];
  }
  const exhausted = { ...state, id: edge.exhausted, trace: [...state.trace, "exhausted"] };
  if (edge.max === 1) {
    return [exhausted];
  }
  return [normal, exhausted];
}

function expand(plan: WorkflowPlan, state: State, queue: State[], arm: Arm): void {
  const { id, facts, trace } = state;
  const node = at(plan, id);
  const available = node.edges.filter(
    (edge) => node.kind !== "branch" || edge.outcome === branchOutcome(node, facts),
  );
  for (const edge of available) {
    for (const fact of results(plan, id, edge.outcome)) {
      const path = [...trace, `${id}: ${edge.outcome}`];
      if (id === arm.member) {
        arm.summary.exits.push({ fact: commitMember(fact, facts, arm.outer), trace: path });
      } else {
        queue.push(...successors({ ...state, facts: publish(facts, [fact]), trace: path }, edge));
      }
    }
  }
}

function completeJoin(
  plan: WorkflowPlan,
  state: State,
  edge: WorkflowEdge,
  context: { arm: Arm; queue: State[] },
): void {
  const { arm, queue } = context;
  for (const fact of results(plan, state.id, edge.outcome)) {
    if (state.id === arm.member) {
      arm.summary.exits.push({ fact, trace: state.trace });
    } else {
      queue.push(...successors({ ...state, facts: publish(state.facts, [fact]) }, edge));
    }
  }
}

function joinExits(
  plan: WorkflowPlan,
  state: State,
  arms: readonly Analysis[],
  context: { arm: Arm; queue: State[] },
): void {
  const { arm, queue } = context;
  const join = joined(plan, state.id);
  const combinations = choices(arms, join.mode);
  for (const edge of join.edges) {
    if (edge.outcome !== "accepted" && edge.outcome !== "resolved") {
      queue.push(...successors({ ...state, trace: [...state.trace, `${state.id}: ${edge.outcome}`] }, edge));
    } else {
      for (const set of combinations) {
        const inputs = publish(
          state.facts,
          set.map((member) => member.fact),
        );
        const trace = [
          ...state.trace,
          ...set.flatMap((member) => member.trace.slice(state.trace.length)),
          `${state.id}: ${edge.outcome}`,
        ];
        authorize(join, inputs, trace);
        const next = { ...state, facts: inputs, trace };
        completeJoin(plan, next, edge, { arm, queue });
      }
    }
  }
}

interface Arm {
  readonly outer: Facts;
  readonly member?: string;
  readonly summary: Analysis;
}

function launch(
  plan: WorkflowPlan,
  state: State,
  fork: ForkNode,
  context: { arm: Arm; queue: State[] },
): Analysis[] {
  const trace = [...state.trace, state.id];
  const arms = fork.edges.map(({ target, outcome }) =>
    explore(
      plan,
      {
        id: target,
        facts: state.facts,
        trace,
        traversed: new Set(),
      },
      outcome,
    ),
  );
  joinExits(plan, { ...state, id: fork.join, trace }, arms, context);
  return arms;
}

/** Only retain distinctions a later read, predicate, or gate can observe. Otherwise
 * a chain of independent choices would generate one state per whole history. */
function observed(plan: WorkflowPlan): Set<string> {
  const names = new Set<string>();
  for (const node of Object.values(plan.nodes)) {
    for (const read of node.reads) {
      names.add(read.node);
    }
    for (const receipt of node.requires) {
      names.add(receipt);
    }
    if (node.kind === "human") {
      for (const read of node.protects) {
        names.add(read.node);
      }
    }
  }
  return names;
}

function explore(plan: WorkflowPlan, start: State, member?: string): Analysis {
  const relevant = observed(plan);
  const seen = new Set<string>();
  const queue = [start];
  const summary = empty();
  const arm: Arm = { outer: start.facts, summary, ...(member !== undefined && { member }) };
  for (const state of queue) {
    const facts = [...state.facts.values()].filter((fact) => relevant.has(fact.id));
    const key = JSON.stringify([state.id, facts, [...state.traversed]]);
    if (!seen.has(key)) {
      seen.add(key);
      const node = at(plan, state.id);
      const trace = [...state.trace, state.id];
      authorize(node, state.facts, trace);
      usage(summary, node, trace);
      if (plan.resolver && "deadlineMs" in node) {
        summary.sessions = Math.max(summary.sessions, 1);
        summary.slots = Math.max(summary.slots, 1);
        summary.escalations = Math.max(summary.escalations, 1);
      }
      if (verifierFor(plan, state.id) !== undefined) {
        summary.slots = Math.max(summary.slots, 2);
      }
      if (node.kind === "fork") {
        simultaneous(summary, launch(plan, state, node, { arm, queue }));
      } else {
        expand(plan, state, queue, arm);
      }
    }
  }
  return summary;
}

function analyze(plan: WorkflowPlan): Demand {
  const { sessions, slots, escalations } = explore(plan, {
    id: plan.start,
    facts: new Map(),
    trace: [],
    traversed: new Set(),
  });
  return { sessions, slots, escalations };
}

export { analyze };
