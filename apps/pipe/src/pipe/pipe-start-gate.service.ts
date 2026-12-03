import { modelOfControlLine, permissionModeOfControlLine } from "./pipe-model-switch.policy.ts";
import { permissionModeSaidBy } from "./pipe-permission-mode.policy.ts";
import type { Insertion } from "./pipe-relay.service.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import { askerNow, takeAnswerLine, writeToProgram } from "./pipe-start-answers.service.ts";
import {
  effortOfControlLine,
  type StartAsk,
  startAskOf,
  type ToolCall,
  toolCallOf,
  toolErrorLineOf,
  withModelArgument,
} from "./pipe-start-call.policy.ts";
import type { GateState, PendingStart, StartGate, StartGateOptions } from "./pipe-start-gate.types.ts";
import {
  forget,
  hasOpenRecords,
  intentFor,
  keepUnder,
  leaveNotice,
  saySelf,
  withdraw,
} from "./pipe-start-intents.service.ts";
import {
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
 * the list does not hold itself, with the list, and leaves a notice that a session of its family may be about to
 * start. When Desktop's answer names the new session it addresses what was asked to that session, whose launcher
 * starts on it before its first turn (`pipe-start-intent.policy.ts`), and tells the program what the session
 * started on (`pipe-start-follow.service.ts`), or plainly why not. What a proposal asked is kept under its card.
 * Nothing here stops, clears or resends a turn, and nothing here can stop a line: whatever fails is said, and the
 * call and its answer pass as they were written.
 */

const SESSION_SERVER = "ccd_session";
const START_TOOL = "start_session";
const DISMISS_TOOL = "dismiss_task";

/**
 * What is left for `ask` before Desktop reads its call. A start leaves a notice: a session of this family may be
 * about to start. An offer waits for the user, and its session takes this session's model or the user's pick, so
 * it keeps a card of its own that asks nothing: its session then never takes what another card of its title asked.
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
    notice = leaveNotice(options, intent);
  }
  return { ask, intent, notice, offerCard, generation };
}

/** A program's `start_session` call, before Desktop reads it: refused here, rewritten, or left to pass. */
function takeStartCall(state: GateState, call: ToolCall): boolean {
  const raw = startAskOf(call.args);
  let { model } = raw;
  if (raw.model !== undefined) {
    const models = pickerModelsOf(state.options.args);
    const listed = resolveModel(raw.model, models);
    if (listed === undefined && state.insertToChild === undefined) {
      return false;
    }
    if (listed === undefined) {
      // The call's own line is still read by whoever tracks what the program has open: told once that is done.
      queueMicrotask(() => state.options.onAnsweredHere(call.requestId));
      writeToProgram(state, toolErrorLineOf(call, unknownModelTextOf(raw.model, models)));
      return true;
    }
    // Desktop is asked for the name its picker lists; the launch keeps the context-window tag it was asked with.
    model = `${listed}${windowTagOf(raw.model)}`;
  }
  const ask: StartAsk = { ...raw, model };
  // A session elsewhere has no launcher here: its call and its answer are Desktop's alone.
  if (ask.isLocal) {
    state.pending.set(call.requestId, pendingFor(state, ask));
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

/** Desktop's control lines to the program: the model, effort and mode it sets are this session's from then on. */
function tryInterceptStdin(state: GateState, line: string): boolean {
  const model = modelOfControlLine(line);
  const effort = effortOfControlLine(line);
  state.model = model ?? state.model;
  state.effort = effort ?? state.effort;
  state.mode = permissionModeOfControlLine(line) ?? state.mode;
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
    mode: launched.mode,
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
