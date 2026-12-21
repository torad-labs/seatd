import type { WorkflowCase, WorkflowFact, WorkflowPlan } from "@seatd/workflow/plan";
import { replayDirectory } from "../adapters/host-files/workflow-files.adapter.ts";
import { invoke } from "./artifact.adapter.ts";
import type { Graph } from "./graph.types.ts";
import { type Observation, simulate, start, supply } from "./simulation.service.ts";
import { digest, nodeOf } from "./values.policy.ts";

interface Difference {
  node: string;
  previous: WorkflowFact | undefined;
  current: WorkflowFact;
}

async function decide(run: Graph, id: number, root: string): Promise<WorkflowFact> {
  const call = run.effects.find((effect) => effect.activation === id);
  if (call === undefined) {
    throw new Error("missing decision");
  }
  const spec = nodeOf(run, call.node);
  if (spec.kind !== "decision") {
    throw new Error("replay cannot execute an activity");
  }
  const result = await invoke(
    spec,
    { id: call.id, inputs: call.inputs, fingerprint: call.fingerprint },
    { deadline: Date.now() + spec.deadlineMs, signal: new AbortController().signal, root },
  );
  return { node: call.node, ...result };
}

async function verifyPinned(
  plan: WorkflowPlan,
  fixture: WorkflowCase,
  original: { root: string; rows: Observation[] },
): Promise<void> {
  const baseline = start(plan, fixture);
  // A recorded decision is an assertion, not an oracle. Reconstruct it on the
  // original pinned code, without running any of the recorded activities.
  async function verify(index: number): Promise<void> {
    const row = fixture.facts[index];
    if (row === undefined) {
      return;
    }
    if (nodeOf(baseline, row.node).kind === "decision") {
      const call = baseline.activations.find((a) => a.node === row.node && a.phase === "executing");
      if (call === undefined) {
        throw new Error("missing pinned decision");
      }
      const observed = await decide(baseline, call.id, original.root);
      if (digest([row.outcome, row.output]) !== digest([observed.outcome, observed.output])) {
        throw new Error(`recorded decision differs from pinned code: ${row.node}`);
      }
    }
    supply(baseline, row, { at: index + 1, expected: original.rows[index] });
    return Promise.resolve(index + 1).then(verify);
  }
  await verify(0);
}

async function compareDecisions(
  plan: WorkflowPlan,
  fixture: WorkflowCase,
  edited: WorkflowPlan,
): Promise<unknown> {
  const original = simulate(plan, fixture);
  const run = start(edited, fixture);
  const changes: Difference[] = [];
  using dir = replayDirectory();
  await verifyPinned(plan, fixture, { root: dir.path, rows: original.decisions });
  // Never issue an external effect. A changed pure decision may change the
  // path, but a recorded activity is usable only with its exact input versions.
  async function compare(index: number): Promise<unknown> {
    if (run.status !== "running") {
      return { status: run.status, changes, unreached: fixture.facts.slice(index).map((fact) => fact.node) };
    }
    const prior = fixture.facts[index];
    const waiting = run.activations.filter((a) => a.phase === "executing" || a.phase === "waiting");
    const step = waiting.find((activation) => activation.node === prior?.node) ?? waiting.at(0);
    if (step === undefined) {
      throw new Error("workflow has no observable producer");
    }
    const spec = nodeOf(run, step.node);
    let next = prior;
    let expected: Observation | undefined = original.decisions[index];
    if (spec.kind === "decision") {
      next = await decide(run, step.id, dir.path);
      expected = undefined;
      if (
        prior === undefined ||
        prior.node !== next.node ||
        digest([prior.outcome, prior.output]) !== digest([next.outcome, next.output])
      ) {
        changes.push({ node: step.node, previous: prior, current: next });
      }
    }
    if (
      next === undefined ||
      next.node !== step.node ||
      supply(run, next, { at: index + 1, expected }) === undefined
    ) {
      return { status: "unknown", node: step.node, changes, inputs: step.inputs };
    }
    return Promise.resolve(index + 1).then(compare);
  }
  return await compare(0);
}

export { compareDecisions };
