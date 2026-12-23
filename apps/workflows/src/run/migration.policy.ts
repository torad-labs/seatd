import type {
  CounterMove,
  FieldSource,
  Json,
  Output,
  PlanMigration,
  WorkflowNode,
  WorkflowPlan,
} from "@seatd/workflow/plan";
import type { Graph, Version } from "./graph.types.ts";
import { readsFacts } from "./projection.policy.ts";
import { checkResult, digest, nodeOf, readValue } from "./values.policy.ts";

/*
 * Carrying a run into another plan, at a boundary where nothing is running. The new plan says, as data, what its old
 * steps are called now, where each field of an old output goes, and which bounded edge inherits a spent budget. It is
 * worked out on a copy and checked whole: an approval still protects the very values it was given for, a budget is
 * never handed back, and an open question still asks what it asked. Otherwise the run stays as it was.
 */

type Rename = (id: string) => string;
type Spec = Omit<PlanMigration, "from">;

function movedField(spec: Spec, node: string, field: string): string {
  const fields = spec.outputs?.[node] ?? {};
  const moved = Object.entries(fields).find(([, source]) => "from" in source && source.from === field);
  return moved?.[0] ?? field;
}

/** An old step as the new plan would have written it, had it changed nothing but the names. */
function inNewNames(node: WorkflowNode, spec: Spec, rename: Rename): WorkflowNode {
  const read = <T extends { readonly node: string; readonly field: string }>(entry: T): T => {
    const source = rename(entry.node);
    return { ...entry, node: source, field: movedField(spec, source, entry.field) };
  };
  const edges = node.edges.map((edge) => ({
    ...edge,
    target: rename(edge.target),
    ...(edge.exhausted !== undefined && { exhausted: rename(edge.exhausted) }),
  }));
  const step = { edges, reads: node.reads.map(read), requires: node.requires.map(rename) };
  if (node.kind === "human") {
    return { ...node, ...step, protects: node.protects.map(read) };
  }
  return { ...node, ...step };
}

function checkReaders(run: Graph, proposed: Graph, expected: (id: string) => WorkflowNode): void {
  if (digest([run.plan.translator]) !== digest([proposed.plan.translator])) {
    throw new Error("migration changes the workflow translator");
  }
  // Resuming the same reader against different evidence would reinterpret its watermark.
  for (const [index, { kind, node, receipt, facts }] of proposed.effects.entries()) {
    const pipe = kind === "observe" || kind === "agent";
    const missing = pipe && receipt !== undefined && facts === undefined;
    if (missing && readsFacts(proposed.plan, node)) {
      throw new Error("migration needs a pipe projection not frozen at acceptance");
    }
    const prior = run.effects[index]?.node ?? node;
    if (kind === "observe" && digest(expected(prior)) !== digest(nodeOf(proposed, node))) {
      throw new Error("migration changes a bound observation");
    }
    if (kind === "observe" && prior !== node) {
      throw new Error("migration renames a bound observation");
    }
  }
}

function transformed(output: Output, fields: Readonly<Record<string, FieldSource>>): Output {
  const next: Record<string, Json> = { ...output };
  for (const source of Object.values(fields)) {
    if ("from" in source) {
      delete next[source.from];
    }
  }
  for (const [field, source] of Object.entries(fields)) {
    if ("from" in source) {
      const value = output[source.from];
      if (value === undefined || !Object.hasOwn(output, source.from)) {
        throw new Error(`migration reads a missing field: ${source.from}`);
      }
      next[field] = value;
    } else {
      next[field] = source.value;
    }
  }
  return next;
}

/** The same run under the new names, with each accepted output in its new shape. Nothing is checked yet. */
function carried(run: Graph, plan: WorkflowPlan, spec: Spec): Graph {
  const rename: Rename = (id: string): string => spec.nodes?.[id] ?? id;
  const refs = (list: readonly Version[]): Version[] =>
    list.map((ref) => ({ node: rename(ref.node), version: ref.version }));
  return {
    ...run,
    plan,
    accepted: run.accepted.map((entry) => {
      const node = rename(entry.node);
      const output = transformed(entry.output, spec.outputs?.[node] ?? {});
      return { ...entry, node, output, sources: refs(entry.sources) };
    }),
    activations: run.activations.map((step) => ({
      ...step,
      node: rename(step.node),
      sources: refs(step.sources),
      visible: refs(step.visible),
      ...(step.branch !== undefined && { branch: { ...step.branch, member: rename(step.branch.member) } }),
    })),
    cases: run.cases.map((entry) => ({ ...entry, sources: refs(entry.sources) })),
    effects: run.effects.map((effect) => ({
      ...effect,
      node: rename(effect.node),
      sources: refs(effect.sources),
      ...(effect.verifier !== undefined && {
        verifier: { ...effect.verifier, node: rename(effect.verifier.node) },
      }),
    })),
    counters: countersOf(run, plan, spec),
  };
}

type EdgeName = NonNullable<CounterMove["to"]>;

/** Where a spent budget goes: where the plan says, or to the same edge. A dropped edge drops its budget with it. */
function counterTarget(
  from: EdgeName,
  move: CounterMove | undefined,
  options: { readonly plan: WorkflowPlan; readonly spec: Spec },
): EdgeName | undefined {
  const same = { node: options.spec.nodes?.[from.node] ?? from.node, outcome: from.outcome };
  if (move === undefined) {
    return same;
  }
  const isKept = options.plan.nodes[same.node]?.edges.some((edge) => edge.outcome === same.outcome);
  if (move.to === undefined && isKept === true) {
    throw new Error("migration drops the budget of an edge that is still there");
  }
  return move.to;
}

function countersOf(run: Graph, plan: WorkflowPlan, spec: Spec): Record<string, number> {
  const counters: Record<string, number> = {};
  for (const [name, count] of Object.entries(run.counters)) {
    const [node, outcome, fork]: [string, string, number?] = JSON.parse(name);
    const move = spec.counters?.find((entry) => entry.node === node && entry.outcome === outcome);
    const to = counterTarget({ node, outcome }, move, { plan, spec });
    if (to !== undefined) {
      const used = move?.used ?? count;
      const bounded = plan.nodes[to.node]?.edges.find((edge) => edge.outcome === to.outcome);
      const key = JSON.stringify([to.node, to.outcome, fork]);
      const isTaken = Object.hasOwn(counters, key);
      if (bounded?.max === undefined || bounded.max < used || used < count || isTaken) {
        throw new Error("incompatible retry counter");
      }
      counters[key] = used;
    }
  }
  return counters;
}

/** No two steps this run has been at may end up as one, renamed or not: each value must keep saying whose it is. */
function checkNames(run: Graph, rename: Rename): void {
  const taken = new Map<string, string>();
  for (const { node } of [...run.accepted, ...run.activations, ...run.effects]) {
    const name = rename(node);
    if ((taken.get(name) ?? node) !== node) {
      throw new Error("migration makes one step of two that this run has been at");
    }
    taken.set(name, node);
  }
}

function readsOf(node: WorkflowNode): WorkflowNode["reads"] {
  if (node.kind === "human") {
    return [...node.reads, ...node.protects];
  }
  return node.reads;
}

function checkEvidence(run: Graph, proposed: Graph, expected: (id: string) => WorkflowNode): void {
  for (const [index, receipt] of proposed.accepted.entries()) {
    const prior = expected(run.accepted[index]?.node ?? receipt.node);
    const next = nodeOf(proposed, receipt.node);
    checkResult(next, receipt);
    if (
      next.kind !== prior.kind ||
      digest(next.requires) !== digest(prior.requires) ||
      (next.kind === "human" && digest(prior) !== digest(next))
    ) {
      throw new Error("migration changes protected evidence");
    }
  }
}

/** Whether a question that was put still asks the same. A step a person finished for its session is asked no more. */
function asksTheSame(prior: WorkflowNode, node: WorkflowNode, isOpen: boolean): boolean {
  if (isOpen || prior.kind === "human" || prior.kind === "decide") {
    return digest(prior) === digest(node);
  }
  const outcomes = (step: WorkflowNode): readonly string[] => step.edges.map(({ outcome }) => outcome);
  return digest(outcomes(prior)) === digest(outcomes(node));
}

/**
 * A question, open or answered, was about these values, whoever answered it and whatever kind of step it was put for.
 * They may have moved, never changed.
 */
function checkQuestions(run: Graph, proposed: Graph, expected: (id: string) => WorkflowNode): void {
  const answered = new Set(
    run.cases.filter(({ answer }) => answer !== undefined).map((entry) => entry.activation),
  );
  for (const [index, before] of run.activations.entries()) {
    const step = proposed.activations[index];
    const isOpen = before.phase === "waiting";
    // A session that decided closed the case without an answer in it, and its decision stands all the same.
    const isDecided = before.phase === "accepted" && nodeOf(run, before.node).kind === "decide";
    if (step !== undefined && (isOpen || isDecided || answered.has(before.id))) {
      const node = nodeOf(proposed, step.node);
      const inputs = readsOf(node).map((read) => readValue(proposed, structuredClone(step), read));
      if (!asksTheSame(expected(before.node), node, isOpen)) {
        throw new Error("migration changes a frozen case");
      }
      if (digest(inputs) !== digest(before.inputs)) {
        throw new Error("migration changes the values a decision was given");
      }
    }
  }
}

function migrate(run: Graph, plan: WorkflowPlan, options: { at: number; digest: string }): void {
  if (
    run.digest !== options.digest ||
    run.status !== "running" ||
    run.effects.some(
      (effect) => !["settled", "revoked"].includes(effect.state) || effect.cleanup === "required",
    ) ||
    run.activations.some((step) => step.phase === "executing" || step.phase === "forked")
  ) {
    throw new Error("migration needs the current plan at a quiescent boundary");
  }
  const spec: Spec = plan.migrations?.find((entry) => entry.from === run.digest) ?? {};
  const rename: Rename = (id: string): string => spec.nodes?.[id] ?? id;
  checkNames(run, rename);
  const proposed = carried(run, plan, spec);
  const expected = (id: string): WorkflowNode => inNewNames(nodeOf(run, id), spec, rename);
  checkReaders(run, proposed, expected);
  checkEvidence(run, proposed, expected);
  checkQuestions(run, proposed, expected);
  const changes = proposed.accepted.flatMap((entry, index) => {
    const before = run.accepted[index]?.output;
    if (digest(before) === digest(entry.output)) {
      return [];
    }
    return [
      { version: entry.version, node: entry.node, before: digest(before), after: digest(entry.output) },
    ];
  });
  const to = digest(plan);
  Object.assign(run, proposed, { digest: to });
  run.migrations.push({
    from: options.digest,
    to,
    at: options.at,
    ...(changes.length > 0 && { changes }),
  });
}

export { migrate };
