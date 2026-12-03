import { modelOfControlLine, permissionModeOfControlLine } from "./pipe-model-switch.policy.ts";
import { permissionModeSaidBy } from "./pipe-permission-mode.policy.ts";
import type { Insertion } from "./pipe-relay.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import {
  type StartAsk,
  startAskOf,
  startedSessionOf,
  type ToolAnswer,
  type ToolCall,
  toolAnswerOf,
  toolCallOf,
  toolErrorLineOf,
  waitingCardOf,
  withAnswerNote,
  withModelArgument,
} from "./pipe-start-call.policy.ts";
import type { StartFollow } from "./pipe-start-follow.service.ts";
import { isClaimFor, isIntentBy, startNoteOf } from "./pipe-start-intent.policy.ts";
import {
  hasCardIntent,
  type IntentWriter,
  keepCardIntent,
  leaveIntent,
} from "./pipe-start-intents.service.ts";
import {
  BYPASS_MODE,
  pickerFormOf,
  pickerModelsOf,
  resolveModel,
  unknownModelTextOf,
  windowTagOf,
} from "./pipe-start-model.policy.ts";

/*
 * What a Desktop pipe seat's launcher does with its program's `ccd_session.start_session` calls
 * (32-pipe-seats.md section 2.1), whatever program runs under it: Claude, or a translator for another provider's
 * model. Before Claude Desktop sees a call it resolves the model asked against the picker's list and answers a name
 * the list does not hold itself, with the list; it leaves the model and effort asked as an intent for the launcher
 * of the session the call starts (`pipe-start-intent.policy.ts`), which starts on them before its first turn. When
 * Desktop answers, it tells the program what the session started on (`pipe-start-follow.service.ts`), or plainly
 * why not. Nothing here stops, clears or resends a turn: the session is on its model before it has one.
 */

const SESSION_SERVER = "ccd_session";
const START_TOOL = "start_session";
const DISMISS_TOOL = "dismiss_task";
/** How Desktop's answer to `dismiss_task` opens when the card stays. */
const NOT_WITHDRAWN = "Not withdrawn";

interface StartGate {
  /** Asked of each line the program writes before Desktop reads it: true when the gate keeps it to answer or rewrite. */
  takeChildLine(line: string): boolean;
  /** Asked of each control line Desktop writes: true when the gate keeps it from the program for now. */
  tryInterceptStdin(line: string): boolean;
  bindInsert(insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void;
  /** A replacement program took over: the calls of the one before it are answered to no one. */
  onChildReplaced(): void;
  stop(): void;
}

interface StartGateOptions extends IntentWriter {
  readonly follow: StartFollow;
  writeToDesktop(line: string): void;
  /** The launcher answered one of the program's calls itself, so Desktop never heard of it. */
  onAnsweredHere(requestId: string): void;
}

/** A call Desktop has not answered yet, and the intent left for the session it starts. */
interface PendingStart {
  readonly ask: StartAsk;
  /** The intent's record, for a call that left one: removed again when the call starts nothing. */
  readonly intentName: string | undefined;
  readonly generation: number;
}

interface GateState {
  readonly options: StartGateOptions;
  readonly pending: Map<string, PendingStart>;
  /** The record each proposal card's intent is kept under, by the card's id. */
  readonly cards: Map<string, string>;
  /** The card each `dismiss_task` call names, by request id. */
  readonly dismissals: Map<string, string>;
  insertToChild: ((line: string, isCurrent?: () => boolean) => Promise<Insertion>) | undefined;
  model: string | undefined;
  mode: string | undefined;
  generation: number;
  isStopped: boolean;
}

/** Answers `call` to the program here, as a tool that failed saying `text`: Desktop never reads the call. */
function refuseHere(state: GateState, call: ToolCall, text: string): void {
  // The call's own line is still read by whoever tracks what the program has open: told once that is done.
  queueMicrotask(() => state.options.onAnsweredHere(call.requestId));
  void state.insertToChild?.(toolErrorLineOf(call, text)).catch((error: unknown) => {
    state.options.onError?.(`seatd-pipe: start_session refusal was not written: ${describeError(error)}`);
  });
}

/** A program's `start_session` call, before Desktop reads it: refused here, rewritten, or left to pass. */
function takeStartCall(state: GateState, call: ToolCall): boolean {
  const raw = startAskOf(call.args);
  let { model } = raw;
  if (raw.model !== undefined) {
    const models = pickerModelsOf(state.options.args);
    const listed = resolveModel(raw.model, models);
    if (listed === undefined) {
      refuseHere(state, call, unknownModelTextOf(raw.model, models));
      return true;
    }
    // Desktop is asked for the name its picker lists; the launch keeps the context-window tag it was asked with.
    model = `${listed}${windowTagOf(raw.model)}`;
  }
  const ask: StartAsk = { ...raw, model };
  const hasAsk = model !== undefined || ask.effort !== undefined;
  if (ask.kind === "proposalStart") {
    if (hasCardIntent(state.options, state.cards, ask.taskId)) {
      state.pending.set(call.requestId, { ask, intentName: undefined, generation: state.generation });
    }
    return false;
  }
  if (hasAsk) {
    const { model: askerModel, mode } = state;
    const intentName = leaveIntent(state.options, ask, { askerModel, canApply: mode === BYPASS_MODE });
    // A start no intent could be left for (elsewhere, a fork, untitled) is Desktop's alone: its answer says it all.
    if (intentName !== undefined) {
      state.pending.set(call.requestId, { ask, intentName, generation: state.generation });
      // The session may start before Desktop answers, or days later from a card: its claim is read whenever it comes.
      state.options.follow.watchLater();
    }
  }
  if (model === undefined || pickerFormOf(model) === raw.model) {
    return false;
  }
  state.options.writeToDesktop(withModelArgument(call, pickerFormOf(model)));
  return true;
}

function takeChildLine(state: GateState, line: string): boolean {
  state.mode = permissionModeSaidBy(line) ?? state.mode;
  if (state.isStopped || !(line.includes(START_TOOL) || line.includes(DISMISS_TOOL))) {
    return false;
  }
  const call = toolCallOf(line);
  if (call?.serverName !== SESSION_SERVER) {
    return false;
  }
  if (call.tool === DISMISS_TOOL && typeof call.args.task_id === "string") {
    state.dismissals.set(call.requestId, call.args.task_id);
    return false;
  }
  return call.tool === START_TOOL && takeStartCall(state, call);
}

/** Desktop's answer to a start that named a session, written to the program with what the session started on. */
async function answerStarted(
  state: GateState,
  started: { readonly line: string; readonly child: string; readonly pending: PendingStart },
): Promise<void> {
  const { line, child, pending } = started;
  let noted = line;
  try {
    const outcome = await state.options.follow.outcomeOf(child);
    const asked = {
      model: pending.ask.model ?? outcome?.claim.askedModel,
      effort: pending.ask.effort ?? outcome?.claim.askedEffort,
    };
    if (asked.model !== undefined || asked.effort !== undefined) {
      noted = withAnswerNote(
        line,
        startNoteOf(asked, { claim: outcome?.claim, unrecorded: outcome?.unrecorded }),
      );
    }
  } catch (error: unknown) {
    state.options.onError?.(`seatd-pipe: start_session follow-up failed: ${describeError(error)}`);
  }
  const isCurrent = (): boolean => !state.isStopped && state.generation === pending.generation;
  if (isCurrent()) {
    await state.insertToChild?.(noted, isCurrent);
  }
}

/** Desktop's answer to a `start_session` call the gate holds: true when the gate keeps it to note it. */
function takeStartAnswer(state: GateState, line: string, answer: ToolAnswer): boolean {
  const pending = state.pending.get(answer.requestId);
  if (pending === undefined) {
    return false;
  }
  state.pending.delete(answer.requestId);
  const child = startedSessionOf(answer.text);
  if (child !== undefined && !answer.isError && state.insertToChild !== undefined) {
    void answerStarted(state, { line, child, pending }).catch((error: unknown) => {
      state.options.onError?.(`seatd-pipe: start_session answer was not written: ${describeError(error)}`);
    });
    return true;
  }
  const { intentName } = pending;
  let taskId: string | undefined;
  if (!answer.isError) {
    taskId = waitingCardOf(pending.ask.kind, answer.text);
  }
  if (taskId !== undefined && keepCardIntent(state.options.store, intentName, taskId)) {
    state.cards.set(taskId, intentName);
  } else if (intentName !== undefined) {
    // Nothing started and no card waits: the intent has no session to wait for.
    state.options.store?.remove(intentName);
  }
  return false;
}

/** Desktop's control lines to the program: the model and mode it sets are this session's own from then on. */
function tryInterceptStdin(state: GateState, line: string): boolean {
  state.model = modelOfControlLine(line) ?? state.model;
  state.mode = permissionModeOfControlLine(line) ?? state.mode;
  if (state.isStopped || (state.pending.size === 0 && state.dismissals.size === 0)) {
    return false;
  }
  const answer = toolAnswerOf(line);
  const dismissed = state.dismissals.get(answer?.requestId ?? "");
  if (answer === undefined || dismissed === undefined) {
    return answer !== undefined && takeStartAnswer(state, line, answer);
  }
  state.dismissals.delete(answer.requestId);
  const name = state.cards.get(dismissed);
  if (!answer.isError && name !== undefined && !answer.text.startsWith(NOT_WITHDRAWN)) {
    state.options.store?.remove(name);
    state.cards.delete(dismissed);
  }
  return false;
}

function createStartGate(
  options: StartGateOptions,
  launched: { readonly model: string | undefined; readonly mode: string | undefined },
): StartGate {
  const state: GateState = {
    options,
    pending: new Map(),
    cards: new Map(),
    dismissals: new Map(),
    insertToChild: undefined,
    model: launched.model,
    mode: launched.mode,
    generation: 0,
    isStopped: false,
  };
  // Sessions this one asked for before its launcher last started may still start, or have: they are followed.
  const isOwn = (name: string): boolean =>
    isIntentBy(name, options.hostSession) || isClaimFor(name, options.hostSession);
  if ((options.store?.names() ?? []).some(isOwn)) {
    options.follow.watchLater();
  }
  return {
    takeChildLine: (line: string): boolean => takeChildLine(state, line),
    tryInterceptStdin: (line: string): boolean => tryInterceptStdin(state, line),
    bindInsert: (insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void => {
      state.insertToChild = insert;
    },
    onChildReplaced: (): void => {
      state.generation += 1;
      state.pending.clear();
      state.dismissals.clear();
    },
    stop: (): void => {
      state.isStopped = true;
      state.pending.clear();
      state.dismissals.clear();
      options.follow.stop();
    },
  };
}

export type { StartGate, StartGateOptions };
export { createStartGate };
