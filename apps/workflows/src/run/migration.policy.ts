import type { WorkflowPlan } from "@seatd/workflow/plan";
import type { Graph } from "./graph.types.ts";
import { readsFacts } from "./projection.policy.ts";
import { checkResult, digest, nodeOf } from "./values.policy.ts";

function checkReaders(run: Graph, proposed: Graph): void {
  if (digest([run.plan.translator]) !== digest([proposed.plan.translator])) {
    throw new Error("migration changes the workflow translator");
  }
  // Resuming the same reader against different evidence would reinterpret its watermark.
  for (const { kind, node, receipt, facts } of run.effects) {
    const pipe = kind === "observe" || kind === "agent";
    const missing = pipe && receipt !== undefined && facts === undefined;
    if (missing && readsFacts(proposed.plan, node)) {
      throw new Error("migration needs a pipe projection not frozen at acceptance");
    }
    if (kind === "observe" && digest(nodeOf(run, node)) !== digest(nodeOf(proposed, node))) {
      throw new Error("migration changes a bound observation");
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
  const proposed = { ...run, plan };
  checkReaders(run, proposed);
  for (const receipt of run.accepted) {
    const prior = nodeOf(run, receipt.node);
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
  for (const step of run.activations) {
    if (step.phase === "waiting" && digest(nodeOf(run, step.node)) !== digest(nodeOf(proposed, step.node))) {
      throw new Error("migration changes a frozen case");
    }
  }
  for (const [name, count] of Object.entries(run.counters)) {
    const [node, outcome]: [string, string] = JSON.parse(name);
    const edge = nodeOf(proposed, node).edges.find((candidate) => candidate.outcome === outcome);
    if (edge?.max === undefined || edge.max < count) {
      throw new Error("incompatible retry counter");
    }
  }
  run.plan = plan;
  run.digest = digest(plan);
  run.migrations.push({ from: options.digest, to: run.digest, at: options.at });
}

export { migrate };
