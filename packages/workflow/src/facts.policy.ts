import type { BranchNode, WorkflowNode, WorkflowPlan } from "./plan.types.ts";
import { reject } from "./schema.policy.ts";
import { at } from "./structure.policy.ts";

type Bucket = string | boolean | null;
interface Fact {
  readonly id: string;
  /** Only predicate-visible field values, including any tested $outcome. */
  readonly values: Readonly<Record<string, Bucket>>;
  readonly receipt?: readonly string[];
}
type Facts = ReadonlyMap<string, Fact>;

function dependencies(node: WorkflowNode): string[] {
  const reads = node.reads.map((read) => read.node);
  if (node.kind === "human") {
    reads.push(...node.protects.map((read) => read.node));
  }
  return [...reads, ...node.requires];
}

function authorize(node: WorkflowNode, facts: Facts, trace: readonly string[]): void {
  const reads = [...node.reads];
  if (node.kind === "human") {
    reads.push(...node.protects);
  }
  for (const read of reads) {
    if (!facts.has(read.node) && read.fallback === undefined) {
      reject("output", `${read.node}.${read.field} is not guaranteed`, trace);
    }
  }
  for (const gate of node.requires) {
    if (facts.get(gate)?.receipt === undefined) {
      reject("receipt", `Missing or stale positive receipt: ${gate}`, trace);
    }
  }
}

function branchOutcome(node: BranchNode, facts: Facts): "yes" | "no" {
  const [read] = node.reads;
  if (read === undefined) {
    throw new Error("Missing comparison");
  }
  const source = facts.get(read.node);
  let value = read.fallback;
  if (source !== undefined) {
    value = source.values[read.field];
  }
  if ((value === node.equals) !== node.isNegated) {
    return "yes";
  }
  return "no";
}

/** Partition literals exactly at their uses. null denotes every string unequal to every tested literal. */
function domains(plan: WorkflowPlan, id: string): Map<string, Set<Bucket>> {
  const domainsByField = new Map<string, Set<Bucket>>();
  for (const node of Object.values(plan.nodes)) {
    if (node.kind === "branch" && node.reads[0]?.node === id) {
      const [read] = node.reads;
      const choices = domainsByField.get(read.field) ?? new Set<Bucket>();
      choices.add(node.equals);
      if (typeof node.equals === "boolean") {
        choices.add(!node.equals);
      } else {
        choices.add(null);
      }
      domainsByField.set(read.field, choices);
    }
  }
  return domainsByField;
}

function results(plan: WorkflowPlan, id: string, outcome: string): Fact[] {
  const node = at(plan, id);
  const possible = domains(plan, id);
  // The edge has already been chosen. Untested labels all compare unequal; the
  // actual label still belongs to the trace, not to the observable state.
  if (possible.get("$outcome")?.has(outcome) === true) {
    possible.set("$outcome", new Set([outcome]));
  } else {
    possible.delete("$outcome");
  }
  let receipt: string[] | undefined;
  if (node.kind === "human" && node.protects.length > 0) {
    if (possible.has("approved")) {
      possible.set("approved", new Set([outcome === "approved"]));
    }
    if (outcome === "approved" && Object.values(plan.nodes).some((step) => step.requires.includes(id))) {
      receipt = dependencies(node);
    }
  }
  let alternatives: Fact[] = [{ id, values: {}, ...(receipt !== undefined && { receipt }) }];
  for (const [key, values] of possible) {
    alternatives = alternatives.flatMap((fact) =>
      Array.from(values, (value) => ({
        ...fact,
        values: { ...fact.values, [key]: value },
      })),
    );
  }
  return alternatives;
}

function revoked(fact: Fact): Fact {
  return { id: fact.id, values: fact.values };
}

/** Facts are immutable; publishing a new version revokes receipts, even when the values coincide. */
function publish(visible: Facts, updates: readonly Fact[]): Facts {
  const next = new Map(visible);
  for (const fact of updates) {
    next.set(fact.id, fact);
  }
  for (const [id, fact] of next) {
    if (fact.receipt?.some((source) => updates.some((update) => source === update.id))) {
      next.set(id, revoked(fact));
    }
  }
  return next;
}

/** An approval inside an arm cannot carry a private version past the join. */
function commitMember(fact: Fact, local: Facts, outer: Facts): Fact {
  if (fact.receipt?.some((source) => local.get(source) !== outer.get(source))) {
    return revoked(fact);
  }
  return fact;
}

export { authorize, branchOutcome, commitMember, type Fact, type Facts, publish, results };
