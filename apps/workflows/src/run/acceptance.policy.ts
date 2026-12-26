import type { CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import { isCoreFact } from "@seatd/protocol/pipe-interfaces-core";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import { adapterFactFromFrame } from "@seatd/protocol/pipe-stream-v2-facts";
import type { CallResult, Output, WorkflowNode } from "@seatd/workflow/plan";
import { singleOutcome } from "./graph.machine.ts";
import type { Effect } from "./graph.types.ts";
import { breakWords, isBreak } from "./projection.policy.ts";
import { closed, noteAnswer, opened } from "./prompt.policy.ts";
import { areAuthorized, hasUnresolvedSteer, noteSteer, steerAction, steerInput } from "./steer.policy.ts";
import { checkResult } from "./values.policy.ts";

type ActionFrame = Extract<PipeStreamV2Frame, { kind: "action" }>;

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

function requireOriginal(effect: Effect, frame: ActionFrame, input?: string): void {
  if (
    (input !== undefined && frame.args.text !== input) ||
    (effect.child !== undefined && frame.child !== effect.child) ||
    effect.proof.action !== undefined
  ) {
    throw new Error("action does not match the original input");
  }
}

/** The step's own input, as the pipe wrote it down. */
function isOwnInput(effect: Effect, frame: PipeStreamV2Frame): frame is ActionFrame {
  return (
    frame.kind === "action" &&
    frame.sender === effect.seat &&
    frame.actionId === effect.id &&
    frame.action === "input" &&
    frame.generation === effect.generation
  );
}

function fromOutcome(effect: Effect, frame: Extract<PipeStreamV2Frame, { kind: "outcome" }>): void {
  if (frame.payload?.sender !== effect.seat) {
    return;
  }
  if (frame.actionId === effect.id && frame.status === "refused") {
    throw new Error("input refused");
  }
  noteAnswer(effect, frame.actionId, frame.status);
  noteSteer(effect, frame.actionId, frame.status);
}

function turnEvidence(effect: Effect, frame: PipeStreamV2Frame, input?: string): string | undefined {
  if (effect.source !== frame.source) {
    throw new Error("wrong journal source");
  }
  if (isBreak(frame)) {
    throw new Error(`capture ended or incomplete before a proven reply (${breakWords(frame)})`);
  }
  if (isOwnInput(effect, frame)) {
    requireOriginal(effect, frame, input);
    effect.proof.action = frame.seq;
    return undefined;
  }
  if (effect.proof.action === undefined || (effect.child !== undefined && frame.child !== effect.child)) {
    return undefined;
  }
  return fromRunning(effect, frame);
}

/** What a frame says once the step's input is in: a steer, an answer to one of its actions, or its reply. */
function fromRunning(effect: Effect, frame: PipeStreamV2Frame): string | undefined {
  if (!("generation" in frame) || frame.generation !== effect.generation) {
    return undefined;
  }
  if (frame.kind === "fact") {
    return fromFact(effect, frame);
  }
  if (frame.kind === "action" && frame.sender === effect.seat) {
    steerAction(effect.proof, frame);
  } else if (frame.kind === "outcome") {
    fromOutcome(effect, frame);
  }
  return undefined;
}

/** A brief that never began a turn has no reply to wait for, so the attempt ends now and not at its deadline. */
function requireTaken(effect: Effect, fact: Extract<CoreFact, { name: "input" }>): void {
  const { input, status } = fact.payload;
  if (input !== effect.id) {
    return;
  }
  if (status === "dropped" || status === "withdrawn") {
    throw new Error("the program never took the brief");
  }
  if (status === "uncertain") {
    throw new Error("nobody can say whether the program took the brief");
  }
  if (status === "absorbed") {
    throw new Error("the brief joined a turn somebody else began");
  }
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
  if (fact.name === "input") {
    requireTaken(effect, fact);
    steerInput(proof, fact);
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

/**
 * A subagent's prompt, or one asked between turns, may outlive the turn that replied, so only one of the turn's own puts
 * its reply in doubt.
 */
function isTurnWaiting({ prompts }: Effect["proof"]): boolean {
  return prompts.some(
    ({ agent, isBetweenTurns, outcome }) =>
      agent === undefined && isBetweenTurns === undefined && outcome === undefined,
  );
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
    !areAuthorized(effect, contributors) ||
    hasUnresolvedSteer(proof) ||
    unconfirmed.length > 0 ||
    isTurnWaiting(proof) ||
    status !== "succeeded" ||
    reply === null
  ) {
    throw new Error("reply missing entry, causal opening, or contributions this run authorized");
  }
  return reply;
}

export { decodeReply, ReplacedTurn, turnEvidence };
