import type { CallResult } from "@seatd/workflow/plan";
import {
  aggregate,
  commitResult,
  forkMembers,
  leaveFork,
  revoke,
  singleOutcome,
  stopRun,
} from "./graph.machine.ts";
import type { Activation, Effect, Graph, Principal } from "./graph.types.ts";
import { exhaust, expireCase, intend, intervene, recover, routeFailure } from "./intervention.machine.ts";
import { faultOf, givenUp, retiringOwner, type Settlement } from "./resolver.policy.ts";
import { answerOf, authorize, digest, mayHaveBegun, nodeOf, repeatable } from "./values.policy.ts";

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
      if (run.plan.resolver && spec.pool.length === 0) {
        intend(run, step, run.plan.resolver.pool[0]);
      } else if (spec.pool.length > 0) {
        let index = run.cases.length;
        if (run.plan.resolver) {
          index = step.attempts;
        }
        intend(run, step, spec.pool[index % spec.pool.length]);
      }
      return;
    case "agent":
      intend(run, step, spec.session);
      return;
    case "observe":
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
  if (retiringOwner(run, effect)) {
    throw new Error("previous session retiring");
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

/** Runs the step again as its resolver asks, or ends the attempt and says why. */
function conclude(run: Graph, step: Activation, effect: Effect, answer: Settlement): void {
  effect.state = "settled";
  effect.cleanup = "required";
  effect.evidence = answer.evidence;
  const spec = nodeOf(run, step.node);
  const why = givenUp(run, step, effect.recovery?.failed ?? "", answer);
  if (why === undefined && "deadlineMs" in spec) {
    const entry = run.cases.find((candidate) => candidate.id === effect.recovery?.caseId);
    if (entry) {
      entry.isWithdrawn = true;
    }
    step.phase = "ready";
    step.deadline = answer.at + spec.deadlineMs;
  } else {
    effect.reason = why ?? "failed attempt";
    exhaust(run, step, answer.at, effect.reason);
  }
}

function settle(run: Graph, effect: Effect, options: Settlement): void {
  const step = active(run, effect);
  if (effect.recovery && options.recoveryAction !== undefined) {
    conclude(run, step, effect, options);
    advance(run, options.at);
    return;
  }
  if (effect.recovery) {
    answerOf(run, step, options.result);
  }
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
  if (run.plan.resolver && (effect.kind === "escalation" || options.isUncertain)) {
    recover(run, step, effect, options.at);
    advance(run, options.at);
    return;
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
  if (!options.isUncertain && routeFailure(run, step, options)) {
    advance(run, options.at);
    return;
  }
  if (run.plan.resolver) {
    recover(run, step, effect, options.at);
    advance(run, options.at);
    return;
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

function expireAttempt(run: Graph, step: Activation, at: number): void {
  const effect = run.effects.find((e) => e.activation === step.id && e.attempt === step.attempts);
  if (effect !== undefined && step.phase === "executing") {
    const node = nodeOf(run, step.node);
    const uncertain = mayHaveBegun(effect) && !repeatable(node);
    const fault = faultOf(run, effect);
    let reason = "deadline";
    if (fault !== undefined) {
      reason = `deadline: ${fault}`;
    }
    effect.fault = undefined;
    if (effect.state === "intended") {
      // Expiry does not authorize dispatch, even when an earlier owner is still retiring.
      effect.state = "fenced";
    }
    fail(run, effect, { at, reason, isUncertain: uncertain });
  }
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
    if (run.status !== "running" || step.phase === "cancelled") {
      return;
    }
    expireCase(run, step);
    if (step.phase === "forked") {
      leaveFork(run, step, { outcome: "cancelled", at });
      advance(run, at);
      return;
    }
    expireAttempt(run, step, at);
    if (step.phase === "waiting") {
      expireCase(run, step);
      if (run.plan.resolver) {
        exhaust(run, step, at, "approval deadline");
        advance(run, at);
      } else {
        step.deadline = null;
      }
    }
  }
}

export { advance, expire, fail, fence, resolveCase, settle };
