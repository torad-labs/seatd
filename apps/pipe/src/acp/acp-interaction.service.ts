import type {
  FactHead,
  InputOrigin,
  InteractionEvidence,
  InteractionFact,
  PromptAsked,
  PromptOutcome,
} from "./acp-interaction.types.ts";
import { toldCallOf } from "./acp-interaction-calls.policy.ts";
import { emit, heardOn, settlePromptAs } from "./acp-interaction-facts.service.ts";
import {
  admitInput,
  confirmInput,
  dispatchInputs,
  requeueInput,
  settleInput,
} from "./acp-interaction-inputs.service.ts";
import type { BoundGeneration, TraceState, TurnEnding } from "./acp-interaction-state.types.ts";
import {
  bindGeneration,
  endTurn,
  noteReplyStep,
  openTurn,
  releaseGeneration,
  restartReply,
  retireGeneration,
  turnOutput,
} from "./acp-interaction-turns.service.ts";
import { endTask, noteSettings } from "./acp-interaction-work.service.ts";
import type {
  InteractionObserver,
  SettingsHeld,
  TaskEnding,
  TurnOutput,
} from "./acp-interaction-work.types.ts";

/*
 * The session's interaction trace (`acp-interaction.types.ts`, docs/pipe-interaction-identity.md). The bridge tells it
 * what it did and saw, at the places it decides: a connection adopted or let go of, an input taken in, given to `agy`,
 * read, given back, withdrawn or refused, a turn begun and ended, a card drawn and settled, and what the drawer drew
 * of a turn's work. It turns those into facts in one order and hands each to the observer.
 *
 * It holds only what is open (`acp-interaction-state.types.ts`), so nothing is kept as history, and anything said
 * later of what it let go of (an old connection's update or end, a repeated end, a read of an input whose turn is over)
 * finds nothing and changes nothing. It writes nowhere and never feeds back into the bridge: with no observer, or any
 * observer, Desktop is told exactly what it is told without it.
 */

interface InteractionTrace {
  /** The connection was adopted: it is the session's next generation, and any other still held is replaced. */
  bind(connection: object, name: string | undefined): void;
  /** The session is over with the connection: its open turn ends as lost, and its open prompts close. */
  retire(connection: object): void;
  /**
   * The connection is gone: its open prompts close and nothing it says counts any more. An input's turn on it stays
   * open until the bridge says how it ended (`endTurn`), as that input may be given again to the next connection.
   */
  release(connection: object): void;
  admit(input: string, admission: { readonly origin: InputOrigin; readonly isAnonymous: boolean }): void;
  /** The inputs were given to `agy` on the connection, in one prompt, in order. */
  dispatch(connection: object, inputs: readonly string[]): void;
  /** A turn began on the connection: the input's, or `agy`'s own (null). */
  openTurn(connection: object, opener: string | null): void;
  /** Evidence that `agy` took the input in its connection's open turn. */
  confirm(
    connection: object,
    confirmed: { readonly input: string; readonly evidence: InteractionEvidence },
  ): void;
  /** `agy` let go of the input unread: it leaves its turn and waits to be given again. */
  requeue(input: string, reason: string): void;
  settleInput(input: string, settled: Parameters<typeof settleInput>[2]): void;
  turnOutput(connection: object, output: TurnOutput): void;
  /** `agy` threw an attempt at its reply away: of what the turn drew, only `kept` still counts toward the reply. */
  restartReply(connection: object, kept: string): void;
  /** `agy`'s transcript recorded a reply step, with no tool call, in the connection's open turn. */
  replyStep(connection: object, content: string): void;
  endTurn(connection: object, ending: TurnEnding): void;
  /**
   * The person is asked something: in the connection's open turn if any, or, of no connection, by the translator
   * itself, whose question outlives a turn and its connection.
   */
  openPrompt(connection: object | undefined, asked: PromptAsked): void;
  settlePrompt(prompt: string, outcome: PromptOutcome): void;
  /** What the session runs `agy` with, whether or not one is open to run with it yet. */
  noteSettings(settings: SettingsHeld): void;
  /** A task ended that no open connection draws. */
  endTask(ending: TaskEnding): void;
}

function openPrompt(state: TraceState, connection: object | undefined, asked: PromptAsked): void {
  let held: BoundGeneration | undefined;
  let { call } = asked;
  if (connection !== undefined) {
    held = heardOn(state, connection);
    if (held === undefined) {
      return;
    }
    call = toldCallOf(held.generation, call);
  }
  if (state.prompts.has(asked.prompt)) {
    return;
  }
  const turn = held?.turn?.id;
  const input = structuredClone(asked.input);
  state.prompts.set(asked.prompt, { native: asked.native, generation: held?.generation, turn });
  emit(
    state,
    held?.generation,
    (head: FactHead): InteractionFact => ({
      ...head,
      kind: "prompt",
      status: "opened",
      ...asked,
      call,
      input,
      turn,
    }),
  );
}

function createInteractionTrace(options: {
  readonly source: string;
  readonly observe: InteractionObserver | undefined;
}): InteractionTrace {
  const state: TraceState = {
    source: options.source,
    observe: options.observe,
    seq: 0,
    generations: 0,
    turns: 0,
    bound: new Map(),
    inputs: new Map(),
    prompts: new Map(),
    calls: new Map(),
    tasks: new Map(),
    ended: new WeakMap(),
  };
  return {
    bind: (connection: object, name: string | undefined): void => bindGeneration(state, connection, name),
    retire: (connection: object): void => retireGeneration(state, connection, "lost"),
    release: (connection: object): void => releaseGeneration(state, connection),
    admit: (input: string, admission: Parameters<InteractionTrace["admit"]>[1]): void =>
      admitInput(state, input, admission),
    dispatch: (connection: object, inputs: readonly string[]): void =>
      dispatchInputs(state, connection, inputs),
    openTurn: (connection: object, opener: string | null): void => openTurn(state, connection, opener),
    confirm: (connection: object, confirmed: Parameters<InteractionTrace["confirm"]>[1]): void =>
      confirmInput(state, connection, confirmed),
    requeue: (input: string, reason: string): void => requeueInput(state, input, reason),
    settleInput: (input: string, settled: Parameters<InteractionTrace["settleInput"]>[1]): void =>
      settleInput(state, input, settled),
    turnOutput: (connection: object, output: TurnOutput): void => turnOutput(state, connection, output),
    restartReply: (connection: object, kept: string): void => restartReply(state, connection, kept),
    replyStep: (connection: object, content: string): void => noteReplyStep(state, connection, content),
    endTurn: (connection: object, ending: TurnEnding): void => endTurn(state, connection, ending),
    openPrompt: (connection: object | undefined, asked: PromptAsked): void =>
      openPrompt(state, connection, asked),
    settlePrompt: (prompt: string, outcome: PromptOutcome): void => settlePromptAs(state, prompt, outcome),
    noteSettings: (settings: SettingsHeld): void => noteSettings(state, settings),
    endTask: (ending: TaskEnding): void => endTask(state, ending),
  };
}

/** The trace of a session that started as `source`, its facts handed to the session's observer if it has one. */
function sessionInteractionTrace(
  deps: { readonly observeInteraction?: InteractionObserver | undefined },
  source: string,
): InteractionTrace {
  return createInteractionTrace({ source, observe: deps.observeInteraction });
}

export type { TurnEnding } from "./acp-interaction-state.types.ts";
export type { InteractionTrace };
export { createInteractionTrace, sessionInteractionTrace };
