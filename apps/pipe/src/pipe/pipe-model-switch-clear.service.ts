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
 * `initialize`, which it does after its `system:init`. A replacement that cannot start is rolled back onto the
 * conversation the session was on, and Desktop is told it was not cleared. A clear sent while a turn runs waits for
 * that turn's `result`, as Claude Code's queue holds one, and the person's later messages wait behind it; Desktop's
 * other lines, such as a permission answer or an interrupt, go on to the running program meanwhile. On plain Claude
 * the line goes to Claude Code, which clears natively.
 */

interface ClearHooks {
  cancelScopeOf(argv: readonly string[]): string | undefined;
  watch(child: PipeChild): void;
  /** Ends the seat when neither a fresh program nor the one before could be started, as a failed switch does. */
  settleFailed(line: string, model: string): void;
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
    freshSessionId: newId,
    openingLines: {
      replaced: [conversationResetFrame(clear, { oldId, newId, now })],
      rolledBack: [notClearedFrame(clear, { oldId, uuid: crypto.randomUUID() })],
    },
    cancelScopeOf: hooks.cancelScopeOf,
    watch: hooks.watch,
  });
  const isRolledBack = swapped !== undefined && "sink" in swapped && swapped.isRolledBack === true;
  if (!isRolledBack) {
    state.sessionId = newId;
    state.afterInitialize = [
      clearEchoFrame(clear, newId),
      clearResultFrame(clear, { newId, uuid: crypto.randomUUID() }),
    ];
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
      hooks.settleFailed(clear.line, modelOfSession(state));
    },
  };
}

/** Desktop's lines owed once the replacement answers the replayed `initialize`, told when that answer is absorbed. */
function takeAfterInitialize(state: SwitchState, line: string): ((answer: string) => void) | undefined {
  const owed = state.afterInitialize;
  if (owed === undefined || !isInitializeControlLine(line)) {
    return undefined;
  }
  state.afterInitialize = undefined;
  return (): void => {
    for (const owedLine of owed) {
      state.stdoutRelay?.insertLine(owedLine);
    }
  };
}

export type { ClearHooks };
export { decideTypedClear, takeAfterInitialize };
