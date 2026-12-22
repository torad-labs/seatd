import type { CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import { isCoreFact } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2-facts";
import type { CallResult, Output, WorkflowNode } from "@seatd/workflow/plan";
import { singleOutcome } from "./graph.machine.ts";
import type { Effect } from "./graph.types.ts";
import { breakWords, isBreak } from "./projection.policy.ts";
import { closed, noteAnswer, opened } from "./prompt.policy.ts";
import { checkResult } from "./values.policy.ts";

class ReplacedTurn extends Error {}

function decodeReply(node: WorkflowNode, text: string): CallResult {
  let output: Output;
  try {
    output = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    output = { reply: text };
  }
  let outcome = singleOutcome(node);
  if (node.kind === "decide") {
    if (typeof output.outcome !== "string" || !node.outcomes.includes(output.outcome)) {
      throw new Error("undeclared case answer");
    }
    ({ outcome } = output);
  }
  const result = { outcome, output };
  checkResult(node, result);
  return result;
}

function requireOriginal(
  effect: Effect,
  frame: Extract<PipeStreamV2Frame, { kind: "action" }>,
  input?: string,
): void {
  if (
    (input !== undefined && frame.args.text !== input) ||
    (effect.child !== undefined && frame.child !== effect.child) ||
    effect.proof.action !== undefined
  ) {
    throw new Error("action does not match the original input");
  }
}

function turnEvidence(effect: Effect, frame: PipeStreamV2Frame, input?: string): string | undefined {
  if (effect.source !== frame.source) {
    throw new Error("wrong journal source");
  }
  const { proof } = effect;
  if (isBreak(frame)) {
    throw new Error(`capture ended or incomplete before a proven reply (${breakWords(frame)})`);
  }
  if (
    frame.kind === "action" &&
    frame.sender === effect.seat &&
    frame.actionId === effect.id &&
    frame.action === "input" &&
    frame.generation === effect.generation
  ) {
    requireOriginal(effect, frame, input);
    proof.action = frame.seq;
    return undefined;
  }
  if (proof.action === undefined) {
    return undefined;
  }
  if (effect.child !== undefined && frame.child !== effect.child) {
    return undefined;
  }
  if (
    frame.kind === "outcome" &&
    frame.generation === effect.generation &&
    frame.payload?.sender === effect.seat
  ) {
    if (frame.actionId === effect.id && frame.status === "refused") {
      throw new Error("input refused");
    }
    noteAnswer(effect, frame.actionId, frame.status);
  }
  if (frame.kind !== "fact" || frame.generation !== effect.generation) {
    return undefined;
  }
  return fromFact(effect, frame);
}

function fromFact(effect: Effect, frame: Extract<PipeStreamV2Frame, { kind: "fact" }>): string | undefined {
  const { proof } = effect;
  const fact = adapterFactFromFrame(frame);
  if (!isCoreFact(fact)) {
    return undefined;
  }
  if (fact.name === "promptOpened") {
    opened(effect, fact);
  } else if (fact.name === "promptSettled") {
    closed(effect, fact);
  }
  if (fact.name === "turnOpened" && fact.payload.opener === effect.id) {
    proof.turn = fact.payload.turn;
    proof.opening = fact.id;
  }
  if (
    fact.name === "input" &&
    fact.payload.input === effect.id &&
    fact.payload.status === "entered" &&
    fact.evidence !== "inferred" &&
    fact.evidence !== "transcript"
  ) {
    if (fact.payload.turn !== undefined) {
      proof.input = fact.payload.turn;
    }
    proof.entry = fact.id;
  }
  if (fact.name !== "turnEnded" || fact.payload.opener !== effect.id) {
    return undefined;
  }
  if (frame.payload.isClipped === true) {
    throw new Error("the reply is too long to be recorded whole, so it cannot be accepted");
  }
  if (
    fact.payload.status === "replaced" &&
    fact.evidence === "protocol" &&
    proof.turn === fact.payload.turn &&
    proof.opening !== undefined &&
    fact.parents.includes(proof.opening)
  ) {
    throw new ReplacedTurn("worker turn replaced");
  }
  return confirmedReply(effect, fact);
}

function confirmedReply(effect: Effect, fact: Extract<CoreFact, { name: "turnEnded" }>): string {
  const { proof } = effect;
  const { turn, contributors, unconfirmed, status, reply, detail } = fact.payload;
  if (status !== "succeeded" && detail !== undefined) {
    throw new Error(`the turn ended as ${status}: ${detail}`);
  }
  if (
    proof.entry === undefined ||
    proof.turn !== turn ||
    (proof.input !== undefined && proof.input !== turn) ||
    proof.opening === undefined ||
    !fact.parents.includes(proof.opening) ||
    fact.evidence === "inferred" ||
    contributors.some((input) => input !== effect.id) ||
    unconfirmed.length > 0 ||
    proof.prompts.some((entry) => entry.outcome === undefined) ||
    status !== "succeeded" ||
    reply === null
  ) {
    throw new Error("reply missing entry, causal opening, or exclusive confirmed contributions");
  }
  return reply;
}

export { decodeReply, ReplacedTurn, turnEvidence };
