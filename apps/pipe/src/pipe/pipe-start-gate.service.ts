import {
  modeAnswered,
  modeCarried,
  modeRequested,
  modeSaid,
  modeUnanswerable,
  newModeRecord,
} from "./pipe-mode-record.policy.ts";
import { modelOfControlLine, permissionModeOfControlLine } from "./pipe-model-switch.policy.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import { permissionModeSaidBy } from "./pipe-permission-mode.policy.ts";
import type { Insertion } from "./pipe-relay.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import { askerNow, hasAsk, takeAnswerLine, writeToProgram } from "./pipe-start-answers.service.ts";
import {
  effortOfControlLine,
  type StartAsk,
  startAskOf,
  type ToolCall,
  toolCallOf,
  toolErrorLineOf,
} from "./pipe-start-call.policy.ts";
import type { GateState, PendingStart, StartGate, StartGateOptions } from "./pipe-start-gate.types.ts";
import type { StartIntent } from "./pipe-start-intent.policy.ts";
import {
  cardAsked,
  forget,
  hasOpenRecords,
  intentFor,
  keepUnder,
  leaveNotice,
  rivalCardsOf,
  saySelf,
  withdraw,
} from "./pipe-start-intents.service.ts";
import { listedIdOf, pickerModelsOf, unknownModelTextOf } from "./pipe-start-model.policy.ts";

/*
 * What a Desktop pipe seat's launcher does with its program's `ccd_session.start_session` calls
 * (32-pipe-seats.md section 2.1), whatever program runs under it: Claude, or a translator for another provider's
 * model. Before Claude Desktop sees a call it checks the model asked against the picker's list and answers a name
 * the list does not hold itself, with the list; a listed one passes as the program wrote it, with a notice left that
 * a session of its family may be about to start. When Desktop's answer names the new session it addresses what was asked to that session, whose launcher
 * starts on it before its first turn (`pipe-start-intent.policy.ts`), and tells the program what the session
 * started on (`pipe-start-follow.service.ts`), or plainly why not. What a proposal asked is kept under its card.
 * Nothing here stops, clears or resends a turn, and nothing here can stop a line: whatever fails is said, and the
 * call and its answer pass as they were written.
 */

const SESSION_SERVER = "ccd_session";
const CONTROL_RESPONSE = '"control_response"';
const START_TOOL = "start_session";
const DISMISS_TOOL = "dismiss_task";

/**
 * What a call's notice says was asked: the call's own words, or, for a card started by its id, which gives none,
 * what its card asked under its card's title.
 */
function noticedFor(state: GateState, ask: StartAsk, intent: StartIntent): StartIntent {
  if (ask.kind !== "proposalStart" || ask.taskId === undefined) {
    return intent;
  }
  const card = cardAsked(state.options, ask.taskId);
  if (card === undefined) {
    return intent;
  }
  return { ...intent, title: card.title, model: card.model, effort: card.effort };
}

/**
 * What is left for `ask` before Desktop reads its call. A start that asks for a model or an effort leaves a notice:
 * a session of this family, by this title, may be about to start, and its launcher waits a moment for what was
 * asked. A start that asks for nothing leaves none, so no launch waits for it, unless a waiting card has its title:
 * then its session must know a call started it, or it would take what that card asked. An offer waits for the
 * user, and its session takes this session's model or the user's pick, so it keeps a card of its own that asks
 * nothing: its session then never takes what another card of its title asked.
 */
function pendingFor(state: GateState, ask: StartAsk): PendingStart {
  const { options, generation } = state;
  const intent = intentFor(options, ask, askerNow(state));
  let notice: string | undefined;
  let offerCard: string | undefined;
  if (ask.kind === "offer") {
    offerCard = `offer-${(options.uuid ?? ((): string => crypto.randomUUID()))()}`;
    keepUnder(options, intent, { kind: "card", id: offerCard });
  } else if (ask.kind !== "proposal") {
    const noticed = noticedFor(state, ask, intent);
    if (hasAsk(noticed) || rivalCardsOf(options, noticed) > 0) {
      notice = leaveNotice(options, noticed);
    }
  }
  return { ask, intent, notice, offerCard, generation };
}

/**
 * A program's `start_session` call, before Desktop reads it: refused here when it names a model the picker does
 * not list, else left to pass exactly as the program wrote it.
 */
function takeStartCall(state: GateState, call: ToolCall): boolean {
  const ask = startAskOf(call.args);
  const models = pickerModelsOf(state.options.args);
  if (
    ask.model !== undefined &&
    listedIdOf(ask.model, models) === undefined &&
    state.insertToChild !== undefined
  ) {
    // The call's own line is still read by whoever tracks what the program has open: told once that is done.
    queueMicrotask(() => state.options.onAnsweredHere(call.requestId));
    writeToProgram(state, toolErrorLineOf(call, unknownModelTextOf(ask.model, models)));
    return true;
  }
  // A session elsewhere has no launcher here: its call and its answer are Desktop's alone.
  if (ask.isLocal) {
    state.pending.set(call.requestId, pendingFor(state, ask));
  }
  return false;
}

/** What a line the program wrote says of its mode: the mode it is in, or its answer to a mode Desktop asked for. */
function noteModeOf(state: GateState, line: string): void {
  const said = permissionModeSaidBy(line);
  if (said !== undefined) {
    state.modes = modeSaid(state.modes, said);
    return;
  }
  if (state.modes.open.length === 0 || !line.includes(CONTROL_RESPONSE)) {
    return;
  }
  const answer = seatLineOf(line);
  if (answer.kind === "response" && answer.isSuccess !== undefined) {
    state.modes = modeAnswered(state.modes, answer.requestId, answer.isSuccess);
  }
}

/**
 * A mode Desktop asks the program for stays open until the program answers it. One no answer can be told to be its
 * own counts as refused at once: it has no id, or the program still owes an answer under its id.
 */
function noteModeAsked(state: GateState, line: string): void {
  const mode = permissionModeOfControlLine(line);
  if (mode === undefined) {
    return;
  }
  const asked = seatLineOf(line);
  if (asked.kind !== "request" || state.options.isAsked(line)) {
    state.modes = modeUnanswerable(state.modes, mode);
    return;
  }
  state.modes = modeRequested(state.modes, asked.requestId, mode);
}

function takeChildLine(state: GateState, line: string): boolean {
  noteModeOf(state, line);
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

/**
 * Desktop's control lines to the program: the model and effort it sets are this session's from then on, and a mode
 * it asks for is this session's once the program takes it.
 */
function tryInterceptStdin(state: GateState, line: string): boolean {
  const model = modelOfControlLine(line);
  const effort = effortOfControlLine(line);
  state.model = model ?? state.model;
  state.effort = effort ?? state.effort;
  noteModeAsked(state, line);
  if (model !== undefined || effort !== undefined) {
    // The sessions this one's waiting cards start are launched on what it runs on at the click.
    saySelf(state.options, askerNow(state));
  }
  return !state.isStopped && takeAnswerLine(state, line);
}

/** Runs `step`, answering false and saying so when it fails: a failure here must never stop a line. */
function guarded(options: StartGateOptions, step: () => boolean): boolean {
  try {
    return step();
  } catch (error: unknown) {
    options.onError?.(`seatd-pipe: start_session handling failed: ${describeError(error)}`);
    return false;
  }
}

function createStartGate(
  options: StartGateOptions,
  launched: {
    readonly model: string | undefined;
    readonly effort: string | undefined;
    readonly mode: string | undefined;
  },
): StartGate {
  const state: GateState = {
    options,
    pending: new Map(),
    dismissals: new Map(),
    insertToChild: undefined,
    model: launched.model,
    effort: launched.effort,
    modes: newModeRecord(launched.mode),
    generation: 0,
    isStopped: false,
  };
  // Sessions this one asked for before its launcher last started may still start, or have: they are followed.
  if (hasOpenRecords(options)) {
    options.follow.watchLater();
  }
  // A launcher that starts again with cards waiting says what its session runs on now.
  saySelf(options, askerNow(state));
  const forgetPending = (): void => {
    for (const { notice, offerCard } of state.pending.values()) {
      withdraw(options, notice);
      if (offerCard !== undefined) {
        forget(options, "card", offerCard);
      }
    }
    state.pending.clear();
    state.dismissals.clear();
  };
  return {
    takeChildLine: (line: string): boolean => guarded(options, () => takeChildLine(state, line)),
    tryInterceptStdin: (line: string): boolean => guarded(options, () => tryInterceptStdin(state, line)),
    bindInsert: (insert: (line: string, isCurrent?: () => boolean) => Promise<Insertion>): void => {
      state.insertToChild = insert;
    },
    onChildReplaced: (): void => {
      state.generation += 1;
      // The program replaced answers nothing more: what it left unanswered is settled as the switch settles it.
      state.modes = modeCarried(state.modes);
      forgetPending();
    },
    stop: (): void => {
      state.isStopped = true;
      forgetPending();
      options.follow.stop();
    },
  };
}

export { createStartGate };
