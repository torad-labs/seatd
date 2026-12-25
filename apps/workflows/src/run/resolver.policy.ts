import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonValue } from "@seatd/protocol/json-value.types";
import type { CallResult } from "@seatd/workflow/plan";
import type { Activation, Effect, Graph } from "./graph.types.ts";
import { answerOf, checkResult, nodeOf } from "./values.policy.ts";

/** What a resolver may do and answer. It is told what the run will refuse, so that its work is not for nothing. */
function repairing(isRetryOnly: boolean, noRetry: string | undefined): string {
  const lines = ["Find why the attempt failed, then reply with one JSON object and nothing else."];
  if (noRetry === undefined) {
    lines.push(
      'If you can remove the cause in your working folder, remove it and reply {"action":"retry"}. Reply that too if the step only has to run again.',
    );
  } else {
    lines.push(`The step cannot be run again, because ${noRetry}.`);
  }
  if (isRetryOnly) {
    lines.push("You cannot substitute this step's result.");
  } else {
    lines.push(
      'If the step\'s result is there or you can produce it, reply {"action":"substitute","outcome":"<one of outcomes>","output":{...}}, where output is an object holding every field in result, not a string.',
    );
  }
  lines.push(
    'Reply {"action":"abort","reason":"<why, and what would unblock it>"} only when nothing you can change would let the run go on. Never report a result that did not happen.',
  );
  return lines.join(" ");
}

function instructions(run: Graph, effect: Effect): string {
  // The action and its replay must carry byte-identical input, including across an upgrade.
  const format = effect.recovery?.format;
  if (format === undefined) {
    return "Inspect the failed attempt. Return {action: substitute, outcome, output}, {action: retry} only if safe, or {action: abort}. Use JSON strings.";
  }
  const spec = nodeOf(run, effect.node);
  const isRetryOnly = "recovery" in spec && spec.recovery === "retry-only";
  if (format === "repair") {
    return repairing(isRetryOnly, effect.recovery?.noRetry);
  }
  const alternatives = '{"action":"retry"} only if repeating the step is safe, or {"action":"abort"}.';
  const prefix = "Inspect the failed attempt. Reply with one JSON object and nothing else:";
  if (isRetryOnly) {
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

/** A reason is shown wherever the run is, so it is a few paragraphs at most. */
const MAX_REASON = 2000;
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
): { result: CallResult; recoveryAction?: "abort" | "retry"; reason?: string } {
  const answer = recoveryObject(text);
  const step = run.activations[effect.activation];
  if (!isJsonObjectValue(answer) || step === undefined) {
    throw new Error("invalid recovery reply");
  }
  if (answer.action === "abort" || answer.action === "retry") {
    let reason: string | undefined;
    if (typeof answer.reason === "string") {
      reason = answer.reason.trim().slice(0, MAX_REASON);
    }
    return {
      recoveryAction: answer.action,
      result: { outcome: answer.action, output: {} },
      ...(reason !== undefined && reason.length > 0 && { reason }),
    };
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

/** What keeps an attempt from going on: its own trouble, or that of retiring the session it waits for. */
function faultOf(run: Graph, effect: Effect): string | undefined {
  const waitsFor = run.effects.find(
    (other) =>
      effect.state === "intended" &&
      other.cleanup === "required" &&
      (other.session === effect.session || other.activation === effect.activation),
  );
  return effect.fault ?? waitsFor?.fault;
}

/** Why a failed step cannot be run again, if it cannot. */
function retryRefusal(run: Graph, step: Activation, failed: string): string | undefined {
  const node = nodeOf(run, step.node);
  const original = run.effects.find((effect) => effect.id === failed);
  if (!(original && "attempts" in node)) {
    return "it is never run twice";
  }
  if (
    node.kind === "activity" &&
    original.state === "uncertain" &&
    node.effect !== "read" &&
    node.effect !== "keyed"
  ) {
    return "nobody can say what it already did, and it is not declared safe to repeat";
  }
  const used = run.effects.filter((effect) => effect.activation === step.id && !effect.recovery).length;
  if (used >= node.attempts) {
    return `it has used all of its attempts (${node.attempts})`;
  }
  return undefined;
}

interface Settlement {
  readonly result: CallResult;
  readonly at: number;
  readonly evidence: string;
  /** What a resolver answered instead of a result, and why it gave up when it did. */
  readonly recoveryAction?: "retry" | "abort";
  readonly reason?: string;
}

/** Why the resolver's answer ends the attempt, or nothing when the step is to run again. */
function givenUp(run: Graph, step: Activation, failed: string, answer: Settlement): string | undefined {
  if (answer.recoveryAction === "abort") {
    return `the resolver gave up: ${answer.reason ?? "it did not say why"}`;
  }
  const refusal = retryRefusal(run, step, failed);
  if (refusal === undefined) {
    return undefined;
  }
  return `the resolver asked to run the step again, and it cannot be: ${refusal}`;
}

export type { Settlement };
export { decodeRecovery, faultOf, givenUp, recoveryBrief, retiringOwner, retryRefusal };
