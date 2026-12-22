import { reservedSlot } from "./capacity.policy.ts";
import { leaveFork, stopRun } from "./graph.machine.ts";
import type { Activation, Effect, Graph, Intervention } from "./graph.types.ts";
import { digest, nodeOf } from "./values.policy.ts";

const ID_LENGTH = 40;

function invocationOf(run: Graph, step: Activation, attempt = step.attempts): string {
  return `wf-${digest([run.id, step.id, attempt]).slice(0, ID_LENGTH)}`;
}

function intend(run: Graph, step: Activation, session?: string, recovery?: Effect["recovery"]): void {
  const spec = nodeOf(run, step.node);
  let kind: Effect["kind"];
  if (recovery || spec.kind === "decide") {
    kind = "escalation";
  } else if (spec.kind === "agent" || spec.kind === "decision" || spec.kind === "activity") {
    ({ kind } = spec);
  } else {
    throw new Error("node cannot issue an effect");
  }
  if (step.deadline === null) {
    throw new Error("unbounded activity");
  }
  step.attempts += 1;
  step.phase = "executing";
  const fingerprint = digest([spec, step.inputs, step.sources, session]);
  run.effects.push({
    proof: { prompts: [] },
    ...(recovery && { recovery }),
    id: invocationOf(run, step),
    ...reservedSlot(run, step),
    ...(!recovery &&
      spec.kind === "activity" &&
      spec.effect === "keyed" && { invocation: invocationOf(run, step, 1) }),
    activation: step.id,
    kind,
    node: step.node,
    attempt: step.attempts,
    state: "intended",
    deadline: step.deadline,
    fingerprint,
    inputs: step.inputs,
    sources: [...step.sources],
    ...(session !== undefined && { session }),
  });
}

function intervene(run: Graph, step: Activation, reason: string): Intervention {
  const node = nodeOf(run, step.node);
  const entry: Intervention = {
    id: `${step.id}:${run.cases.length}`,
    activation: step.id,
    reason,
    inputs: step.inputs,
    sources: [...step.sources],
    outcomes: node.edges.map((edge) => edge.outcome),
    deadline: step.deadline,
    ...(node.kind === "human" && { role: node.role }),
  };
  step.phase = "waiting";
  run.cases.push(entry);
  run.caseEvents ??= [];
  run.caseEvents.push({ kind: "opened", id: entry.id });
  return entry;
}

function exhaust(run: Graph, step: Activation, at: number, reason: string): void {
  const parent = step.branch && run.activations[step.branch.fork];
  if (parent) {
    leaveFork(run, parent, { outcome: "failed", at });
  } else {
    stopRun(run, { status: "abort", reason });
  }
}

function recover(run: Graph, step: Activation, effect: Effect, at: number): void {
  const spec = nodeOf(run, step.node);
  const policy = run.plan.resolver;
  if (!policy) {
    throw new Error("no resolver policy");
  }
  const reason = effect.reason ?? "failed attempt";
  const prior = run.cases.find(
    (candidate) => candidate.activation === step.id && !candidate.answer && !candidate.isWithdrawn,
  );
  if (prior) {
    prior.isWithdrawn = true;
  }
  if (spec.kind === "decide") {
    let { pool, attempts: limit } = policy;
    if (spec.pool.length > 0) {
      ({ pool, attempts: limit } = spec);
    }
    if (step.attempts >= limit) {
      exhaust(run, step, at, reason);
      return;
    }
    step.deadline = at + spec.deadlineMs;
    intervene(run, step, reason);
    intend(run, step, pool[step.attempts % pool.length]);
    return;
  }
  const used = run.effects.filter((e) => e.activation === step.id && e.recovery !== undefined).length;
  if (used >= policy.attempts) {
    exhaust(run, step, at, reason);
    return;
  }
  step.deadline = at + policy.deadlineMs;
  const entry = intervene(run, step, reason);
  intend(run, step, policy.pool[used % policy.pool.length], {
    caseId: entry.id,
    failed: effect.recovery?.failed ?? effect.id,
    format: "object",
  });
}

function expireCase(run: Graph, step: Activation): void {
  const entry = run.cases.find((c) => c.activation === step.id && !c.isWithdrawn && !c.answer);
  if (entry && !entry.isExpired) {
    entry.isExpired = true;
    run.caseEvents ??= [];
    run.caseEvents.push({ kind: "expired", id: entry.id });
  }
}

function routeFailure(run: Graph, step: Activation, options: { at: number; isReplaced?: boolean }): boolean {
  const parent = step.branch && run.activations[step.branch.fork];
  if (!parent) {
    return false;
  }
  let outcome: "replaced" | "failed" = "failed";
  if (options.isReplaced === true) {
    outcome = "replaced";
  }
  leaveFork(run, parent, { outcome, at: options.at });
  return true;
}

export { exhaust, expireCase, intend, intervene, recover, routeFailure };
