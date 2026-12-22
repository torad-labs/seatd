import type { CallResult, WorkflowCase, WorkflowFact, WorkflowPlan } from "@seatd/workflow/plan";
import { advance, fence, resolveCase, settle } from "./advance.machine.ts";
import { newRun } from "./graph.machine.ts";
import type { Acceptance, Graph } from "./graph.types.ts";
import { recorded as fromRecording } from "./recordings.policy.ts";
import { checkOutput, digest, nodeOf } from "./values.policy.ts";

interface Observation {
  node: string;
  fingerprint: string;
  result: CallResult;
}
interface Simulation {
  status: string;
  effects: string[];
  decisions: Observation[];
  unknown?: string;
}
function start(plan: WorkflowPlan, fixture: WorkflowCase): Graph {
  const initial: Acceptance[] = [];
  for (const fact of fixture.initial ?? []) {
    const spec = plan.nodes[fact.node];
    if (spec === undefined || spec.kind === "human" || spec.kind === "observe") {
      throw new Error("initial facts cannot mint approvals or observations");
    }
    checkOutput(spec, fact.output);
    initial.push({ ...fact, activation: -1, version: initial.length, sources: [] });
  }
  const run = newRun(plan, { id: fixture.name, at: 0, initial });
  advance(run, 0);
  return run;
}

function supply(
  run: Graph,
  fact: WorkflowFact,
  options: { at: number; expected: Observation | undefined },
): Observation | undefined {
  const step = run.activations.find(
    (a) => a.node === fact.node && (a.phase === "waiting" || a.phase === "executing"),
  );
  if (step === undefined) {
    return undefined;
  }
  const spec = nodeOf(run, fact.node);
  const result: CallResult = { outcome: fact.outcome, output: fact.output };
  const { sessions } = run.plan;
  let templates: (WorkflowPlan["sessions"][string] | undefined)[] | undefined;
  if (spec.kind === "agent") {
    templates = [sessions[spec.session]];
  } else if (spec.kind === "decide") {
    templates = spec.pool.map((name) => sessions[name]);
  }
  let selection: WorkflowPlan["translator"];
  if (spec.kind === "observe" || templates !== undefined) {
    selection = run.plan.translator;
  }
  const fingerprint = digest([spec, step.inputs, step.sources, templates, selection]);
  if (options.expected !== undefined && options.expected.fingerprint !== fingerprint) {
    return undefined;
  }
  if (step.phase === "waiting") {
    const open = run.cases.find((c) => c.activation === step.id);
    if (open === undefined) {
      throw new Error("missing simulation intervention");
    }
    resolveCase(run, open.id, { at: options.at, actor: { kind: "role", role: fact.role ?? "" }, result });
  } else {
    const effect = run.effects.find((e) => e.activation === step.id && e.state === "intended");
    if (effect === undefined) {
      throw new Error("missing simulated effect");
    }
    const verified = fromRecording(run, effect, fact);
    settle(run, fence(run, effect.id), { result: verified, at: options.at, evidence: fingerprint });
  }
  return { node: fact.node, fingerprint, result };
}

function simulate(plan: WorkflowPlan, fixture: WorkflowCase, previous?: Simulation): Simulation {
  const run = start(plan, fixture);
  const decisions: Observation[] = [];
  for (const [index, fact] of fixture.facts.entries()) {
    const observed = supply(run, fact, { at: index + 1, expected: previous?.decisions[index] });
    if (observed === undefined) {
      if (previous === undefined) {
        throw new Error(`unexpected fact: ${fact.node}`);
      }
      return { status: run.status, decisions, effects: run.effects.map((e) => e.node), unknown: fact.node };
    }
    decisions.push(observed);
  }
  const effects = run.effects.map((effect) => effect.node);
  if (
    previous === undefined &&
    (run.status !== fixture.terminal || JSON.stringify(effects) !== JSON.stringify(fixture.effects))
  ) {
    throw new Error(`simulation diverged: ${run.status}, effects: ${effects.join(", ")}`);
  }
  return { status: run.status, effects, decisions };
}

export type { Observation };
export { simulate, start, supply };
