import { isJsonObjectValue } from "@seatd/protocol/field-readers";
import type { JsonObject } from "@seatd/protocol/json-value.types";
import type { CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import type { Effect, Graph, Principal, Prompt } from "./graph.types.ts";
import { digest } from "./values.policy.ts";

type Open = Extract<CoreFact, { name: "promptOpened" }>;
type Close = Extract<CoreFact, { name: "promptSettled" }>;

function opened(effect: Effect, fact: Open): void {
  const { prompts } = effect.proof;
  const { prompt, native, call, kind, agent, isBetweenTurns, callFingerprint, title, tool, input } =
    fact.payload;
  if (prompts.some((entry) => entry.prompt === prompt && entry.outcome === undefined)) {
    throw new Error("duplicate open prompt");
  }
  const id = `prompt:${digest([effect.id, effect.generation, fact.id, prompt, native, call, callFingerprint])}`;
  prompts.push({
    id,
    fact: fact.id,
    prompt,
    native,
    call,
    kind,
    ...(agent !== undefined && { agent }),
    ...(isBetweenTurns !== undefined && { isBetweenTurns }),
    ...(callFingerprint !== undefined && { callFingerprint }),
    ...(title !== undefined && { title }),
    ...(tool !== undefined && { tool }),
    ...(input !== undefined && { input }),
  });
}

function closed(effect: Effect, fact: Close): void {
  const { prompt, native, call, kind, outcome } = fact.payload;
  const match = effect.proof.prompts.find((entry) => entry.prompt === prompt && entry.outcome === undefined);
  if (
    match === undefined ||
    !fact.parents.includes(match.fact) ||
    match.native !== native ||
    match.call !== call ||
    match.kind !== kind
  ) {
    throw new Error("prompt settlement does not match opening");
  }
  match.outcome = outcome;
}

function answerPrompt(
  run: Graph,
  id: string,
  options: { actor: Principal; answer: JsonObject; at: number },
): void {
  if (options.actor.kind !== "host" || run.status !== "running") {
    throw new Error("only the host may answer a managed prompt");
  }
  const effect = run.effects.find((e) => e.state === "actuated" && e.proof.prompts.some((p) => p.id === id));
  const prompt = effect?.proof.prompts.find((p) => p.id === id);
  if (
    effect === undefined ||
    prompt === undefined ||
    prompt.outcome !== undefined ||
    prompt.answer !== undefined ||
    options.at >= effect.deadline
  ) {
    throw new Error("prompt not open");
  }
  const { decision, answers } = options.answer;
  if (prompt.kind === "permission") {
    if (decision !== "allow" && decision !== "deny") {
      throw new Error("permission requires allow or deny");
    }
    prompt.answer = { decision };
  } else if (decision === "deny") {
    // Declined with no answers, and not without the field: the catalog of an adapter may ask for it.
    prompt.answer = { decision, answers: {} };
  } else {
    if (!isJsonObjectValue(answers)) {
      throw new Error("question requires answers, or a decision of deny");
    }
    prompt.answer = { answers };
  }
}

function pendingAnswer(effect: Effect): Prompt | undefined {
  return effect.proof.prompts.find(
    (p) => p.answer !== undefined && p.outcome === undefined && p.receipt === undefined,
  );
}

function answerId(prompt: Prompt): string {
  return `${prompt.id}:${prompt.refusals?.length ?? 0}`;
}

// Only a definite refusal unlocks correction. Accepted, uncertain and lost
// replies retain their idempotency key until the native request settles.
function noteAnswer(effect: Effect, id: string, outcome: string): void {
  const target = effect.proof.prompts.find((p) => p.outcome === undefined && answerId(p) === id);
  if (target?.answer === undefined) {
    return;
  }
  if (outcome === "refused") {
    target.refusals ??= [];
    target.refusals.push(target.answer);
    target.answer = undefined;
    target.receipt = undefined;
    return;
  }
  target.receipt = outcome;
}

export { answerId, answerPrompt, closed, noteAnswer, opened, pendingAnswer };
