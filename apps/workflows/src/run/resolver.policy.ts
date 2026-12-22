import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { CallResult } from "@seatd/workflow/plan";
import type { Activation, Effect, Graph } from "./graph.types.ts";
import { answerOf, checkResult, nodeOf } from "./values.policy.ts";

function instructions(run: Graph, effect: Effect): string {
  // The action and its replay must carry byte-identical input, including across an upgrade.
  if (effect.recovery?.format === undefined) {
    return "Inspect the failed attempt. Return {action: substitute, outcome, output}, {action: retry} only if safe, or {action: abort}. Use JSON strings.";
  }
  const spec = nodeOf(run, effect.node);
  const alternatives = '{"action":"retry"} only if repeating the step is safe, or {"action":"abort"}.';
  const prefix = "Inspect the failed attempt. Reply with one JSON object and nothing else:";
  if ("recovery" in spec && spec.recovery === "retry-only") {
    return `${prefix} ${alternatives} You cannot substitute this step's result.`;
  }
  const substitute = '{"action":"substitute","outcome":"<one of outcomes>","output":{...}}';
  return `${prefix} ${substitute}, where output is an object holding every field in result, not a string; or ${alternatives}`;
}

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
    prompt: instructions(run, effect),
  };
}

const ACTION = /^\{\s*"action"\s*:/u;

function parsed(text: string): JsonValue | undefined {
  try {
    return JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return undefined;
  }
}

/** Never select a preferred action from multiple objects or from inside another JSON value. */
function recoveryObject(text: string): JsonValue | undefined {
  const whole = parsed(text);
  if (whole !== undefined) {
    return whole;
  }
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start || text.slice(0, start).includes("[") || text.slice(end + 1).includes("]")) {
    return undefined;
  }
  const candidate = text.slice(start, end + 1);
  if (ACTION.test(candidate)) {
    return parsed(candidate);
  }
  return undefined;
}

function decodeRecovery(
  run: Graph,
  effect: Effect,
  text: string,
): { result: CallResult; recoveryAction?: "abort" | "retry" } {
  const answer = recoveryObject(text);
  const step = run.activations[effect.activation];
  if (!isJsonObjectValue(answer) || step === undefined) {
    throw new Error("invalid recovery reply");
  }
  if (answer.action === "abort" || answer.action === "retry") {
    return { recoveryAction: answer.action, result: { outcome: answer.action, output: {} } };
  }
  let output: JsonValue | undefined = answer.output;
  if (typeof output === "string") {
    output = parsed(output);
  }
  if (answer.action !== "substitute" || typeof answer.outcome !== "string" || !isJsonObjectValue(output)) {
    throw new Error("invalid recovery action");
  }
  const result = answerOf(run, step, { outcome: answer.outcome, output });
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
