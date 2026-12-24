import type {
  FactHead,
  InputFact,
  InputOrigin,
  InteractionEvidence,
  InteractionFact,
} from "./acp-interaction.types.ts";
import { detachInput, emit, emitInput, heardOn, removeFrom } from "./acp-interaction-facts.service.ts";
import type { OpenInput, OpenTurn, TraceState } from "./acp-interaction-state.types.ts";

/*
 * The interaction trace's inputs: taken in, given to `agy`, confirmed in a turn, given back, withdrawn or refused. Only
 * what `agy` did with an input moves it into a turn: being sent is never entry, and an admission never touches a turn.
 */

function admitInput(
  state: TraceState,
  input: string,
  admission: { readonly origin: InputOrigin; readonly isAnonymous: boolean },
): void {
  // An input still open keeps its own course: a second admission of it says nothing and changes nothing.
  if (state.inputs.has(input)) {
    return;
  }
  state.inputs.set(input, { status: "admitted", generation: undefined, turn: undefined });
  emit(
    state,
    undefined,
    (head: FactHead): InteractionFact => ({
      ...head,
      kind: "input",
      input,
      status: "admitted",
      turn: undefined,
      evidence: undefined,
      origin: admission.origin,
      isAnonymous: admission.isAnonymous,
    }),
  );
}

function isInTurn(turn: OpenTurn | undefined, input: string): boolean {
  return (
    turn !== undefined &&
    (turn.opener === input ||
      turn.unconfirmed.includes(input) ||
      turn.contributors.some((contributor) => contributor.input === input))
  );
}

/** The inputs were given to `agy` on the connection in one prompt: into its open turn, or the turn they will open. */
function dispatchInputs(state: TraceState, connection: object, inputs: readonly string[]): void {
  const held = heardOn(state, connection);
  if (held === undefined) {
    return;
  }
  // Given again into the turn that holds it already, an input is the same part of that turn.
  const fresh = inputs.filter((input) => !(isInTurn(held.turn, input) || held.waiting.includes(input)));
  for (const input of fresh) {
    detachInput(state, input);
    let turn: string | undefined;
    if (held.turn !== undefined && held.turn.opener !== null) {
      held.turn.unconfirmed.push(input);
      turn = held.turn.id;
    } else {
      held.waiting.push(input);
    }
    state.inputs.set(input, { status: "dispatched", generation: held.generation, turn });
    emitInput(state, input, { status: "dispatched", generation: held.generation, turn, evidence: "sent" });
  }
}

/**
 * A steer read after a no-tool step continues the same turn. Keep any follow-up already streamed past that step. If
 * the driver is behind, remember the missing tail in case it arrives after the read.
 */
function continueReply(turn: OpenTurn, content: string): void {
  const step = content.trimStart();
  const drawn = turn.reply.trimStart();
  const at = drawn.indexOf(step);
  if (step.length > 0 && at >= 0) {
    turn.reply = drawn.slice(at + step.length);
    turn.priorReplyTail = undefined;
  } else if (step.startsWith(drawn)) {
    turn.reply = "";
    turn.priorReplyTail = step.slice(drawn.length);
  } else {
    return;
  }
  turn.replyStep = undefined;
}

/** Moves the confirmed input into its turn: an opener entered it, any other input joined it. Once only. */
function confirmInput(
  state: TraceState,
  connection: object,
  confirmed: { readonly input: string; readonly evidence: InteractionEvidence },
): void {
  const { input, evidence } = confirmed;
  const held = state.bound.get(connection);
  const turn = held?.turn;
  const open: OpenInput | undefined = state.inputs.get(input);
  // The result may have gone out just before a transcript read withdrew the retry. No turn is open to
  // join now, and the next turn must not inherit this read. Only this connection can retire its retry.
  if (
    turn === undefined &&
    held !== undefined &&
    evidence === "read" &&
    open?.status === "requeued" &&
    open.generation === held.generation &&
    open.turn !== undefined
  ) {
    settleInput(state, input, { status: "withdrawn", reason: "retry_withdrawn_after_read" });
    return;
  }
  if (turn === undefined || open === undefined || open.turn !== turn.id) {
    return;
  }
  if (turn.opener === input) {
    if (turn.openerEvidence === undefined) {
      turn.openerEvidence = evidence;
      open.status = "entered";
      emitInput(state, input, { status: "entered", generation: open.generation, turn: turn.id, evidence });
    }
    return;
  }
  // One given back that `agy` read in the turn after all is that turn's too.
  if (!(removeFrom(turn.unconfirmed, input) || open.status === "requeued")) {
    return;
  }
  if (evidence === "read" && turn.replyStep !== undefined) {
    continueReply(turn, turn.replyStep);
  }
  turn.contributors.push({ input, evidence });
  open.status = "absorbed";
  emitInput(state, input, { status: "absorbed", generation: open.generation, turn: turn.id, evidence });
}

function requeueInput(state: TraceState, input: string, reason: string): void {
  const open = state.inputs.get(input);
  if (open === undefined || open.status === "requeued" || open.status === "admitted") {
    return;
  }
  // An opener given back leaves with its turn, which ends as given back.
  if ([...state.bound.values()].some((held) => held.turn?.opener === input)) {
    return;
  }
  detachInput(state, input);
  // Read by an `agy` lost before it did anything with it, it is no longer part of that turn.
  for (const { turn } of state.bound.values()) {
    const at = turn?.contributors.findIndex((contributor) => contributor.input === input) ?? -1;
    if (at >= 0) {
      turn?.contributors.splice(at, 1);
    }
  }
  // It keeps the turn it was given into: `agy` reading it there after all still makes it that turn's.
  open.status = "requeued";
  emitInput(state, input, { status: "requeued", generation: open.generation, turn: open.turn, reason });
}

function settleInput(
  state: TraceState,
  input: string,
  settled: Pick<InputFact, "failedAttempt" | "hookReply"> & {
    readonly status: "withdrawn" | "dropped";
    readonly reason: string;
  },
): void {
  const open = state.inputs.get(input);
  if (open === undefined) {
    return;
  }
  detachInput(state, input);
  state.inputs.delete(input);
  emitInput(state, input, {
    ...settled,
    generation: open.generation,
    turn: open.turn,
  });
}

export { admitInput, confirmInput, dispatchInputs, requeueInput, settleInput };
