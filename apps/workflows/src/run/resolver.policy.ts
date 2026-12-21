import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { CallResult } from "@seatd/workflow/plan";
import type { Activation, Effect, Graph } from "./graph.types.ts";
import { answerOf, checkResult, nodeOf } from "./values.policy.ts";

/** The failed activation retains its input versions. Only a declared resolver may arbitrate it. */
function recoveryBrief(
  run: Graph,
  effect: Effect,
): {
  node: string;
  reason: string | undefined;
  failedAttempt: string;
  journal: string | undefined;
  prompt: string;
} {
  const original = run.effects.find((candidate) => candidate.id === effect.recovery?.failed);
  if (original === undefined) {
    throw new Error("missing failed attempt");
  }
  return {
    node: original.node,
    reason: original.reason,
    failedAttempt: original.id,
    journal: original.journal,
    prompt:
      "Inspect the failed attempt. Return {action: substitute, outcome, output}, {action: retry} only if safe, or {action: abort}. Use JSON strings.",
  };
}

function decodeRecovery(
  run: Graph,
  effect: Effect,
  text: string,
): { result: CallResult; recoveryAction?: "abort" | "retry" } {
  const answer: JsonValue = JSON.parse(text);
  const step = run.activations[effect.activation];
  if (!isJsonObjectValue(answer) || step === undefined) {
    throw new Error("invalid recovery reply");
  }
  if (answer.action === "abort" || answer.action === "retry") {
    return { recoveryAction: answer.action, result: { outcome: answer.action, output: {} } };
  }
  if (
    answer.action !== "substitute" ||
    typeof answer.outcome !== "string" ||
    !isJsonObjectValue(answer.output)
  ) {
    throw new Error("invalid recovery action");
  }
  const result = answerOf(run, step, { outcome: answer.outcome, output: answer.output });
  checkResult(nodeOf(run, step.node), result);
  return { result };
}

/** Cleanup gates replacement even when it uses another template in the pool. */
function retiringOwner(run: Graph, effect: Effect): boolean {
  if (!run.plan.resolver || effect.session === undefined || effect.state !== "intended") {
    return false;
  }
  return run.effects.some(
    (other) =>
      other.id !== effect.id &&
      ((other.activation === effect.activation && other.cleanup === "required") ||
        (other.session === effect.session &&
          (other.cleanup === "required" || other.state === "actuated" || other.state === "fenced"))),
  );
}

function canRetry(run: Graph, step: Activation, failed: string): boolean {
  const node = nodeOf(run, step.node);
  const original = run.effects.find((effect) => effect.id === failed);
  if (!(original && "attempts" in node)) {
    return false;
  }
  if (
    node.kind === "activity" &&
    original.state === "uncertain" &&
    node.effect !== "read" &&
    node.effect !== "keyed"
  ) {
    return false;
  }
  const attempts = run.effects.filter((effect) => effect.activation === step.id && !effect.recovery);
  return attempts.length < node.attempts;
}

export { canRetry, decodeRecovery, recoveryBrief, retiringOwner };
