import type { CoreFact } from "@seatd/protocol/pipe-interfaces.types";
import type { PipeStreamV2Frame } from "@seatd/protocol/pipe-stream-v2.types";
import type { WorkflowNode } from "@seatd/workflow/plan";
import type { Effect, Graph, Principal, Proof, Steer } from "./graph.types.ts";
import { digest, nodeOf } from "./values.policy.ts";

/*
 * Steering a step's running turn. A reply belongs to every input that joined its turn, so a run accepts one only when
 * each of them is the step's own brief or a steer somebody the step names sent through here. The pipe's journal says
 * which joined; the run's graph says which were authorized, before any of them is sent.
 */

const TEXT_LIMIT = 65_536;

type Input = Extract<CoreFact, { name: "input" }>;

function maySteer(node: WorkflowNode, effect: Effect, actor: Principal): boolean {
  if (node.kind !== "agent" || node.steers === undefined || effect.recovery !== undefined) {
    return false;
  }
  return actor.kind === "host" || (actor.kind === "role" && node.steers.includes(actor.role));
}

function steer(
  run: Graph,
  id: string,
  options: { readonly actor: Principal; readonly text: string; readonly at: number },
): void {
  const effect = run.effects.find((candidate) => candidate.id === id);
  const { actor, text, at } = options;
  if (effect?.state !== "actuated" || run.status !== "running" || at >= effect.deadline) {
    throw new Error("no running turn to steer");
  }
  const node = nodeOf(run, effect.node);
  if (!maySteer(node, effect, actor)) {
    throw new Error("this step does not let you steer it");
  }
  if (text.trim().length === 0 || text.length > TEXT_LIMIT) {
    throw new Error("a steer needs text of at most 64 KiB");
  }
  effect.proof.steers ??= [];
  const { steers } = effect.proof;
  steers.push({ id: `steer:${digest([effect.id, steers.length, text])}`, text, actor });
}

/** The next one to send. It waits for the turn to be open, and for the one before it to be answered. */
function pendingSteer(effect: Effect): Steer | undefined {
  if (effect.state !== "actuated" || effect.proof.turn === undefined) {
    return undefined;
  }
  return effect.proof.steers?.find((entry) => entry.receipt === undefined);
}

function noteSteer(effect: Effect, id: string, outcome: string): void {
  const entry = effect.proof.steers?.find((candidate) => candidate.id === id);
  if (entry !== undefined) {
    entry.receipt = outcome;
    if (outcome === "refused") {
      entry.isRefused = true;
    }
  }
}

function steerAction(proof: Proof, frame: Extract<PipeStreamV2Frame, { kind: "action" }>): void {
  const entry = proof.steers?.find((candidate) => candidate.id === frame.actionId);
  if (entry === undefined) {
    return;
  }
  if (frame.args.text !== entry.text || entry.action !== undefined) {
    throw new Error("a steer does not match what was authorized");
  }
  entry.action = frame.seq;
}

/** An input joined the turn when the program itself showed it there, not when it was written. */
function steerInput(proof: Proof, fact: Input): void {
  const entry = proof.steers?.find((candidate) => candidate.id === fact.payload.input);
  if (entry?.action === undefined || fact.evidence === "inferred" || fact.evidence === "transcript") {
    return;
  }
  const { status, turn } = fact.payload;
  if ((status === "absorbed" || status === "entered") && turn === proof.turn) {
    entry.entry = fact.id;
  } else if (status === "dropped" || status === "withdrawn") {
    entry.isRefused = true;
  }
}

/** Every other contributor is a steer this run authorized and the journal shows in this turn. */
function areAuthorized(effect: Effect, contributors: readonly string[]): boolean {
  return contributors.every(
    (input) =>
      input === effect.id ||
      effect.proof.steers?.some((entry) => entry.id === input && entry.entry !== undefined) === true,
  );
}

/** One the program was sent and has not shown: nobody can say whether this reply answers it. */
function hasUnresolvedSteer(proof: Proof): boolean {
  return (
    proof.steers?.some(
      (entry) => entry.action !== undefined && entry.entry === undefined && entry.isRefused !== true,
    ) === true
  );
}

export { areAuthorized, hasUnresolvedSteer, noteSteer, pendingSteer, steer, steerAction, steerInput };
