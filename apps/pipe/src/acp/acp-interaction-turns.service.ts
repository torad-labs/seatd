import type { FactHead, InteractionFact, TurnOutcome, TurnReply } from "./acp-interaction.types.ts";
import {
  detachInput,
  emit,
  emitInput,
  heardOn,
  removeFrom,
  settlePromptAs,
} from "./acp-interaction-facts.service.ts";
import type { BoundGeneration, OpenTurn, TraceState, TurnEnding } from "./acp-interaction-state.types.ts";
import { loseSubagents, loseTools, noteWork } from "./acp-interaction-work.service.ts";
import type { TurnOutput } from "./acp-interaction-work.types.ts";

/*
 * The interaction trace's connections and turns: a connection bound and retired, a turn opened on it, the reply drawn
 * in it assembled from its own output, and its end sealed. A turn ends once; a connection no longer held, or an end
 * naming another opener, reaches nothing.
 */

/** The reply a turn that ended with `outcome` carries, and the outcome its evidence leaves it. */
function replyOf(
  turn: OpenTurn,
  outcome: TurnOutcome,
): { readonly outcome: TurnOutcome; readonly reply: TurnReply | undefined } {
  if (outcome !== "succeeded") {
    return { outcome, reply: undefined };
  }
  // The driver can prefix the next message with a separator the transcript omits. Only remove a late intermediate
  // tail when the next recorded reply proves it is not part of the new answer.
  let text = turn.reply;
  const step = turn.replyStep?.trimStart();
  if (step !== undefined && step !== text.trimStart()) {
    const tail = turn.priorReplyTail;
    if (tail === undefined || !text.startsWith(tail) || text.slice(tail.length).trimStart() !== step) {
      return { outcome: "incomplete", reply: undefined };
    }
    text = text.slice(tail.length);
  }
  if (text.length === 0) {
    return { outcome, reply: undefined };
  }
  let evidence: TurnReply["evidence"] = "protocol";
  if (turn.replyStep !== undefined) {
    evidence = "transcript";
  }
  return { outcome, reply: { text, evidence } };
}

/** The opener's place once its turn ended: refused, given back, confirmed, or never confirmed. */
function settleOpener(
  state: TraceState,
  held: BoundGeneration,
  ended: { readonly turn: OpenTurn; readonly outcome: TurnOutcome; readonly isOpenerRefused: boolean },
): void {
  const { turn, outcome } = ended;
  if (turn.opener === null) {
    return;
  }
  const open = state.inputs.get(turn.opener);
  if (open === undefined || open.turn !== turn.id) {
    return;
  }
  const at = { generation: held.generation, turn: turn.id };
  if (ended.isOpenerRefused && turn.openerEvidence === undefined) {
    state.inputs.delete(turn.opener);
    emitInput(state, turn.opener, { status: "dropped", ...at, reason: "refused by agy" });
    return;
  }
  if (outcome === "requeued") {
    open.status = "requeued";
    emitInput(state, turn.opener, { status: "requeued", ...at, reason: "to be given again" });
    return;
  }
  state.inputs.delete(turn.opener);
  if (turn.openerEvidence === undefined) {
    emitInput(state, turn.opener, { status: "uncertain", ...at });
  }
}

function finishTurn(state: TraceState, held: BoundGeneration, ending: Omit<TurnEnding, "opener">): void {
  const { turn } = held;
  if (turn === undefined) {
    return;
  }
  held.turn = undefined;
  loseTools(state, turn.id);
  const { outcome, reply } = replyOf(turn, ending.outcome);
  settleOpener(state, held, { turn, outcome, isOpenerRefused: ending.isOpenerRefused === true });
  const unconfirmed = [...turn.unconfirmed];
  for (const input of unconfirmed) {
    state.inputs.delete(input);
    emitInput(state, input, { status: "uncertain", generation: held.generation, turn: turn.id });
  }
  for (const contributor of turn.contributors) {
    state.inputs.delete(contributor.input);
  }
  emit(
    state,
    held.generation,
    (head: FactHead): InteractionFact => ({
      ...head,
      kind: "turn",
      status: "ended",
      turn: turn.id,
      opener: turn.opener,
      openerEvidence: turn.openerEvidence,
      contributors: [...turn.contributors],
      unconfirmed,
      outcome,
      stopReason: ending.stopReason,
      reply,
    }),
  );
}

/** Ends the connection's open turn, if any, and keeps which it was until what it used is told. */
function endOn(state: TraceState, connection: object, ending: Omit<TurnEnding, "opener">): void {
  const held = state.bound.get(connection);
  if (held?.turn === undefined) {
    return;
  }
  const { turn, generation } = held;
  finishTurn(state, held, ending);
  if (ending.outcome === "requeued") {
    // The message is the next turn's, and what was used is told with that.
    state.ended.delete(connection);
    return;
  }
  state.ended.set(connection, { generation, turn: turn.id });
}

function losePrompts(state: TraceState, { generation }: BoundGeneration): void {
  for (const [prompt, open] of [...state.prompts.entries()]) {
    if (open.generation === generation) {
      settlePromptAs(state, prompt, "lost");
    }
  }
}

/** Lets go of a connection: its prompts close as lost, its turn ends as `outcome`, what it was given is uncertain. */
function retireGeneration(
  state: TraceState,
  connection: object,
  outcome: Extract<TurnOutcome, "lost" | "replaced">,
): void {
  const held = state.bound.get(connection);
  if (held === undefined) {
    return;
  }
  losePrompts(state, held);
  endOn(state, connection, { outcome, stopReason: undefined });
  loseSubagents(state, held.generation);
  for (const input of held.waiting.splice(0)) {
    state.inputs.delete(input);
    emitInput(state, input, { status: "uncertain", generation: held.generation, turn: undefined });
  }
  state.bound.delete(connection);
  emit(
    state,
    held.generation,
    (head: FactHead): InteractionFact => ({
      ...head,
      kind: "generation",
      status: "retired",
      connection: undefined,
    }),
  );
}

/**
 * The connection is gone, and nothing it says counts any more. How an input's turn open on it ends is the bridge's to
 * say (`endTurn`), since it may give that input again: until then the turn stays open, and only then is it retired.
 */
function releaseGeneration(state: TraceState, connection: object): void {
  const held = state.bound.get(connection);
  if (held === undefined) {
    return;
  }
  losePrompts(state, held);
  held.isReleased = true;
  if (typeof held.turn?.opener !== "string") {
    retireGeneration(state, connection, "lost");
  }
}

function bindGeneration(state: TraceState, connection: object, name: string | undefined): void {
  if (state.bound.has(connection)) {
    return;
  }
  for (const [other, { isReleased }] of [...state.bound]) {
    let outcome: "lost" | "replaced" = "replaced";
    if (isReleased) {
      outcome = "lost";
    }
    retireGeneration(state, other, outcome);
  }
  state.generations += 1;
  const { generations: generation } = state;
  state.bound.set(connection, { generation, turn: undefined, waiting: [], isReleased: false });
  emit(
    state,
    generation,
    (head: FactHead): InteractionFact => ({ ...head, kind: "generation", status: "bound", connection: name }),
  );
}

/** Gives the opener, and what its prompt gave with it, to its new turn. */
function takeIntoTurn(state: TraceState, held: BoundGeneration, turn: OpenTurn): void {
  if (turn.opener === null) {
    return;
  }
  removeFrom(held.waiting, turn.opener);
  detachInput(state, turn.opener);
  for (const input of held.waiting.splice(0)) {
    turn.unconfirmed.push(input);
    state.inputs.set(input, { status: "dispatched", generation: held.generation, turn: turn.id });
  }
  state.inputs.set(turn.opener, { status: "dispatched", generation: held.generation, turn: turn.id });
}

function openTurn(state: TraceState, connection: object, opener: string | null): void {
  const held = heardOn(state, connection);
  // `agy`'s own output inside a turn is that turn's, and its own turn, if that is the one open, is open already.
  if (held === undefined || (held.turn !== undefined && opener === null)) {
    return;
  }
  endOn(state, connection, { outcome: "interrupted", stopReason: undefined });
  state.turns += 1;
  const turn: OpenTurn = {
    id: `turn-${state.turns}`,
    opener,
    openerEvidence: undefined,
    contributors: [],
    unconfirmed: [],
    reply: "",
    replyStep: undefined,
  };
  held.turn = turn;
  takeIntoTurn(state, held, turn);
  emit(
    state,
    held.generation,
    (head: FactHead): InteractionFact => ({ ...head, kind: "turn", status: "opened", turn: turn.id, opener }),
  );
}

function endTurn(state: TraceState, connection: object, ending: TurnEnding): void {
  const held = state.bound.get(connection);
  if (held?.turn === undefined || held.turn.opener !== ending.opener) {
    return;
  }
  endOn(state, connection, ending);
  if (held.isReleased) {
    retireGeneration(state, connection, "lost");
  }
}

/** Whatever the turn said before a call was progress, not its reply. */
function dropReply(turn: OpenTurn | undefined): void {
  if (turn !== undefined) {
    turn.reply = "";
    turn.replyStep = undefined;
    turn.priorReplyTail = undefined;
  }
}

function turnOutput(state: TraceState, connection: object, output: TurnOutput): void {
  const held = heardOn(state, connection);
  if (held?.turn !== undefined && output.kind === "text") {
    held.turn.reply += output.text;
  } else if (output.kind === "call") {
    dropReply(held?.turn);
  }
  noteWork(state, connection, output);
}

function restartReply(state: TraceState, connection: object, kept: string): void {
  const turn = heardOn(state, connection)?.turn;
  if (turn !== undefined) {
    turn.reply = kept;
    turn.replyStep = undefined;
    turn.priorReplyTail = undefined;
  }
}

function noteReplyStep(state: TraceState, connection: object, content: string): void {
  const turn = state.bound.get(connection)?.turn;
  if (turn !== undefined) {
    turn.replyStep = content;
  }
}

export {
  bindGeneration,
  endTurn,
  noteReplyStep,
  openTurn,
  releaseGeneration,
  restartReply,
  retireGeneration,
  turnOutput,
};
