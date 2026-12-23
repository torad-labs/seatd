import type { FactHead, InputFact, InteractionFact, PromptOutcome } from "./acp-interaction.types.ts";
import type { BoundGeneration, TraceState } from "./acp-interaction-state.types.ts";
import type { SessionFact } from "./acp-interaction-work.types.ts";

/* How the interaction trace says a fact: the next in the session's one order, handed to the observer as it is made. */

function emit(
  state: TraceState,
  generation: number | undefined,
  build: (head: FactHead) => SessionFact,
): void {
  state.seq += 1;
  state.observe?.(build({ source: state.source, seq: state.seq, generation }));
}

function emitInput(
  state: TraceState,
  input: string,
  fields: Pick<InputFact, "status" | "generation" | "turn" | "failedAttempt" | "hookReply" | "reason"> & {
    readonly evidence?: InputFact["evidence"];
  },
): void {
  emit(
    state,
    fields.generation,
    (head: FactHead): InteractionFact => ({
      ...head,
      kind: "input",
      input,
      status: fields.status,
      turn: fields.turn,
      evidence: fields.evidence,
      ...(fields.reason !== undefined && { reason: fields.reason }),
      ...(fields.hookReply !== undefined && { hookReply: fields.hookReply }),
      ...(fields.failedAttempt !== undefined && { failedAttempt: fields.failedAttempt }),
    }),
  );
}

/** The connection, while what it says still counts. One let go of says nothing more, though its turn may be open. */
function heardOn(state: TraceState, connection: object): BoundGeneration | undefined {
  const held = state.bound.get(connection);
  if (held?.isReleased === true) {
    return undefined;
  }
  return held;
}

function removeFrom(list: string[], value: string): boolean {
  const at = list.indexOf(value);
  if (at < 0) {
    return false;
  }
  list.splice(at, 1);
  return true;
}

/** Takes the input out of whatever turn or wait of a connection still holds it, unconfirmed. */
function detachInput(state: TraceState, input: string): void {
  for (const held of state.bound.values()) {
    removeFrom(held.waiting, input);
    if (held.turn !== undefined) {
      removeFrom(held.turn.unconfirmed, input);
    }
  }
}

/** Closes the prompt once: a repeated or unknown answer finds nothing. */
function settlePromptAs(state: TraceState, prompt: string, outcome: PromptOutcome): void {
  const open = state.prompts.get(prompt);
  if (open === undefined) {
    return;
  }
  state.prompts.delete(prompt);
  emit(
    state,
    open.generation,
    (head: FactHead): InteractionFact => ({
      ...head,
      kind: "prompt",
      status: "settled",
      prompt,
      native: open.native,
      turn: open.turn,
      outcome,
    }),
  );
}

export { detachInput, emit, emitInput, heardOn, removeFrom, settlePromptAs };
