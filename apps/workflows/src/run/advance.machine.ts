import type { CallResult } from "@seatd/workflow/plan";
import { reservedSlot } from "./capacity.policy.ts";
import {
  aggregate,
  commitResult,
  forkMembers,
  leaveFork,
  revoke,
  singleOutcome,
  stopRun,
} from "./graph.machine.ts";
import type { Activation, Effect, Graph, Intervention, Principal } from "./graph.types.ts";
import { answerOf, authorize, digest, nodeOf, repeatable } from "./values.policy.ts";

const ID_LENGTH = 40;

function invocationOf(run: Graph, step: Activation, attempt = step.attempts): string {
  return `wf-${digest([run.id, step.id, attempt]).slice(0, ID_LENGTH)}`;
}

function intend(run: Graph, step: Activation, session?: string): void {
  const spec = nodeOf(run, step.node);
  let kind: Effect["kind"];
  if (spec.kind === "decide") {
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
    id: invocationOf(run, step),
    ...reservedSlot(run, step),
    ...(spec.kind === "activity" && spec.effect === "keyed" && { invocation: invocationOf(run, step, 1) }),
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
  return entry;
}

function advanceOne(run: Graph, step: Activation, at: number): void {
  const spec = nodeOf(run, step.node);
  authorize(run, step);
  switch (spec.kind) {
    case "end":
    case "abort":
      step.phase = "accepted";
      stopRun(run, { status: spec.kind, reason: spec.reason });
      return;
    case "branch": {
      const yes = (step.inputs[0] === spec.equals) !== spec.isNegated;
      let outcome = "no";
      if (yes) {
        outcome = "yes";
      }
      commitResult(run, step, { result: { outcome, output: {} }, at });
      return;
    }
    case "join": {
      const output = aggregate(step.inputs.at(-1));
      let outcome = singleOutcome(spec);
      if (step.hasSubstitute === true) {
        outcome = "resolved";
      }
      commitResult(run, step, { result: { outcome, output }, at });
      return;
    }
    case "fork":
      forkMembers(run, step, at);
      return;
    case "human":
      intervene(run, step, "approval");
      return;
    case "decide":
      intervene(run, step, "decision");
      if (spec.pool.length > 0) {
        intend(run, step, spec.pool[run.cases.length % spec.pool.length]);
      }
      return;
    case "agent":
      intend(run, step, spec.session);
      return;
    case "activity":
    case "decision":
      intend(run, step);
      return;
    default:
      throw new Error("unsupported node");
  }
}

// All local transitions and the resulting intents commit with their triggering fact.
function advance(run: Graph, at: number): void {
  for (const step of run.activations) {
    if (run.status !== "running") {
      return;
    }
    if (step.phase === "ready") {
      advanceOne(run, step, at);
    }
  }
}

function fence(run: Graph, id: string): Effect {
  const effect = run.effects.find((candidate) => candidate.id === id);
  if (effect?.state !== "intended") {
    throw new Error("effect already fenced or revoked");
  }
  const step = run.activations[effect.activation];
  if (step?.phase !== "executing" || effect.attempt !== step.attempts) {
    throw new Error("attempt replaced");
  }
  authorize(run, step);
  if (effect.fingerprint !== digest([nodeOf(run, step.node), step.inputs, step.sources, effect.session])) {
    throw new Error("effect precondition changed");
  }
  effect.state = "fenced";
  return effect;
}

function active(run: Graph, effect: Effect): Activation {
  const step = run.activations[effect.activation];
  if (
    step?.phase !== "executing" ||
    step.attempts !== effect.attempt ||
    (effect.state !== "fenced" && effect.state !== "actuated")
  ) {
    throw new Error("stale attempt");
  }
  authorize(run, step);
  return step;
}

function settle(
  run: Graph,
  effect: Effect,
  options: { result: CallResult; at: number; evidence: string },
): void {
  const step = active(run, effect);
  commitResult(run, step, options);
  effect.state = "settled";
  effect.receipt = options.result;
  effect.evidence = options.evidence;
  if (effect.session !== undefined) {
    effect.cleanup = "required";
  }
  for (const entry of run.cases) {
    if (entry.activation === step.id && entry.answer === undefined) {
      entry.isWithdrawn = true;
    }
  }
  advance(run, options.at);
}

function fail(
  run: Graph,
  effect: Effect,
  options: { at: number; reason: string; isUncertain: boolean; isReplaced?: boolean },
): void {
  const step = active(run, effect);
  const node = nodeOf(run, step.node);
  effect.reason = options.reason;
  effect.state = "settled";
  if (effect.session !== undefined) {
    effect.cleanup = "required";
  }
  if (options.isUncertain) {
    effect.state = "uncertain";
  }
  const mayRetry = !options.isUncertain || (node.kind === "activity" && node.effect === "keyed");
  if (options.isReplaced !== true && mayRetry && "attempts" in node && step.attempts < node.attempts) {
    // The new attempt takes over the same keyed operation, not a second intent.
    effect.state = "settled";
    step.phase = "ready";
    step.deadline = options.at + node.deadlineMs;
    advance(run, options.at);
    return;
  }
  if (step.branch !== undefined && !options.isUncertain) {
    const parent = run.activations[step.branch.fork];
    if (parent !== undefined) {
      let outcome: "replaced" | "failed" = "failed";
      if (options.isReplaced === true) {
        outcome = "replaced";
      }
      leaveFork(run, parent, { outcome, at: options.at });
      advance(run, options.at);
      return;
    }
  }
  const existing = run.cases.find((entry) => entry.activation === step.id && !entry.isWithdrawn);
  if (existing === undefined) {
    intervene(run, step, options.reason);
  } else {
    step.phase = "waiting";
  }
}

function resolveCase(
  run: Graph,
  id: string,
  options: { actor: Principal; result: CallResult; at: number },
): void {
  const entry = run.cases.find((candidate) => candidate.id === id);
  if (entry === undefined || entry.answer !== undefined || entry.isWithdrawn) {
    throw new Error("case not open");
  }
  const step = run.activations[entry.activation];
  const { actor, at } = options;
  if (
    step === undefined ||
    actor.kind === "seat" ||
    (entry.role !== undefined && actor.kind !== "host" && actor.role !== entry.role)
  ) {
    throw new Error("not the assigned resolver");
  }
  if (actor.kind !== "host" && (entry.isExpired || (entry.deadline !== null && at >= entry.deadline))) {
    throw new Error("expired case requires host intervention");
  }
  const result = answerOf(run, step, options.result);
  if (!entry.outcomes.includes(result.outcome)) {
    throw new Error("answer not permitted by this case");
  }
  entry.answer = { actor, result };
  if (step.phase === "executing") {
    revoke(run, step);
    step.phase = "waiting";
  }
  commitResult(run, step, { actor, result, at, evidence: entry.id });
  advance(run, at);
}

function expire(run: Graph, at: number): void {
  const due = run.activations.filter(
    (step) =>
      step.deadline !== null &&
      step.deadline <= at &&
      step.phase !== "accepted" &&
      step.phase !== "cancelled",
  );
  for (const step of due) {
    if (step.phase === "forked") {
      leaveFork(run, step, { outcome: "cancelled", at });
      advance(run, at);
      return;
    }
    const effect = run.effects.find((e) => e.activation === step.id && e.attempt === step.attempts);
    if (effect !== undefined && step.phase === "executing") {
      const node = nodeOf(run, step.node);
      const uncertain = effect.state !== "intended" && !repeatable(node);
      if (effect.state === "intended") {
        fence(run, effect.id);
      }
      fail(run, effect, { at, reason: "deadline", isUncertain: uncertain });
    }
    if (step.phase === "waiting") {
      const entry = run.cases.find((c) => c.activation === step.id && !c.isWithdrawn);
      if (entry !== undefined) {
        entry.isExpired = true;
      }
      step.deadline = null;
    }
  }
}

export { advance, expire, fail, fence, resolveCase, settle };
