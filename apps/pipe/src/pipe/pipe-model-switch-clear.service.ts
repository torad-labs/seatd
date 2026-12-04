import {
  clearEchoFrame,
  clearResultFrame,
  conversationResetFrame,
  notClearedFrame,
  type TypedClear,
  typedClearOf,
} from "./pipe-clear.policy.ts";
import { isInitializeControlLine, modelOfArgs } from "./pipe-model-switch.policy.ts";
import { executeModelSwap } from "./pipe-model-switch-swap.service.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import type { ControlDecision, SwapResult } from "./pipe-relay.types.ts";
import type { PipeChild } from "./pipe-run.types.ts";
import { learnSessionId } from "./pipe-session-learn.service.ts";

/*
 * A clear typed on a session that runs on a translator (32-pipe-seats.md section 2.1, `pipe-clear.policy.ts`). The
 * launcher keeps the typed line from the program and swaps in a fresh translator for the same model on a new
 * conversation id, resuming nothing, as Desktop's own clear does by restarting the program: the fresh translator
 * opens its own new `agy` session or Codex thread, writes its session record and `system:init` under that id, and
 * a later model switch resumes it. Desktop is told what Claude Code says on a clear: `conversation_reset` before the
 * replacement's output, and the typed message's echo and a `result` once the replacement has answered the replayed
 * `initialize`, which it does after its `system:init`. Those two are the launcher's to give, not the replacement's:
 * if it is stopped before it answers, by a switch, another clear or the launcher's end, they are written before what
 * comes next (`pipe-open-turn.service.ts`). A replacement that cannot start is rolled back onto the conversation the
 * session was on, and Desktop is told it was not cleared. A clear sent while a turn runs waits for that turn's
 * `result`, as Claude Code's queue holds one, and the user messages after it, the person's and seatd's, wait behind
 * it and go to the new conversation; Desktop's other lines, such as a permission answer or an interrupt, go on to the
 * running program meanwhile. On plain Claude the line goes to Claude Code, which clears natively.
 */

/** How a seat ends when a clear could start no program: the model it was for, and the answer to the typed message. */
interface ClearEnding {
  readonly model: string;
  readonly answer: readonly string[];
}

interface ClearHooks {
  cancelScopeOf(argv: readonly string[]): string | undefined;
  watch(child: PipeChild): void;
  /** Ends the seat when neither a fresh program nor the one before could be started, telling Desktop `answer`. */
  settleFailed(line: string, ending: ClearEnding): void;
}

/** The model the fresh translator starts on: the one the session runs, or the translator's default. */
function modelOfSession(state: SwitchState): string {
  return (
    state.activeModel ?? modelOfArgs(state.initial.plainArgs) ?? `${state.activeSwitch?.prefix ?? ""}default`
  );
}

async function runClear(state: SwitchState, clear: TypedClear, hooks: ClearHooks): Promise<SwapResult> {
  await state.swapsAllowed.promise;
  if (state.pendingSignal !== undefined) {
    state.isAbortedBySignal = true;
    state.failedExit = { code: undefined, signal: state.pendingSignal };
    throw new Error(`clear aborted by ${state.pendingSignal}`);
  }
  await learnSessionId(state);
  const oldId = state.sessionId ?? "";
  const newId = crypto.randomUUID();
  const now = new Date().toISOString();
  const swapped = await executeModelSwap(state, {
    model: modelOfSession(state),
    nextSwitch: state.activeSwitch,
    line: clear.line,
    cause: "clear",
    freshSessionId: newId,
    openingLines: {
      replaced: [conversationResetFrame(clear, { oldId, newId, now })],
      owed: [clearEchoFrame(clear, newId), clearResultFrame(clear, { newId, uuid: crypto.randomUUID() })],
      rolledBack: [notClearedFrame(clear, { oldId, uuid: crypto.randomUUID() })],
    },
    cancelScopeOf: hooks.cancelScopeOf,
    watch: hooks.watch,
  });
  const isRolledBack = swapped !== undefined && "sink" in swapped && swapped.isRolledBack === true;
  if (!isRolledBack) {
    state.sessionId = newId;
  }
  return swapped;
}

/** Ends the wait of the messages behind a clear, once it is done, whether it cleared or not. */
function settleClear(state: SwitchState, clear: TypedClear): void {
  const waiting = state.clearWaiting;
  if (waiting?.uuid === clear.uuid) {
    state.clearWaiting = undefined;
    waiting.done.resolve();
  }
}

/** What becomes of a user message from Desktop: a typed clear on a translator is run here; the rest go on. */
function decideTypedClear(state: SwitchState, line: string, hooks: ClearHooks): ControlDecision {
  const clear = typedClearOf(line);
  const waiting = state.clearWaiting;
  if (waiting !== undefined && clear?.uuid !== waiting.uuid) {
    return { later: waiting.done.promise };
  }
  if (clear === undefined || state.activeSwitch === undefined) {
    if (clear !== undefined) {
      settleClear(state, clear);
    }
    return "pass";
  }
  if (state.openTurn?.isTurnOpen() === true) {
    state.clearWaiting ??= { uuid: clear.uuid, done: Promise.withResolvers<void>() };
    return { later: state.openTurn.waitUntilIdle() };
  }
  state.clearWaiting ??= { uuid: clear.uuid, done: Promise.withResolvers<void>() };
  return {
    shouldSendLine: false,
    swap: async (): Promise<SwapResult> => {
      try {
        return await runClear(state, clear, hooks);
      } finally {
        settleClear(state, clear);
      }
    },
    onFailed: (): void => {
      settleClear(state, clear);
      const model = modelOfSession(state);
      const ids = { oldId: state.sessionId ?? "", uuid: crypto.randomUUID() };
      hooks.settleFailed(clear.line, { model, answer: [notClearedFrame(clear, ids, model)] });
    },
  };
}

/** What pays Desktop what the replacement owes once it answers the replayed `initialize`, when `line` is that. */
function payOnInitialize(state: SwitchState, line: string): (() => void) | undefined {
  if (!isInitializeControlLine(line)) {
    return undefined;
  }
  return state.openTurn?.payOwed();
}

/** What a user line seatd puts in waits for before it goes on: a clear not yet run, else nothing. */
function waitOfInsertedUserLine(state: SwitchState): Promise<void> | undefined {
  return state.clearWaiting?.done.promise;
}

export type { ClearEnding, ClearHooks };
export { decideTypedClear, payOnInitialize, waitOfInsertedUserLine };
