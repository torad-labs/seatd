import { drainRequest, isDrainReceipt } from "../translator-drain.policy.ts";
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
import { uuidOfUserLine } from "./pipe-open-turn.policy.ts";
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
 * `result`, as Claude Code's queue holds one, and the person's user messages after it wait behind it and go to the new
 * conversation; Desktop's other lines, such as a permission answer or an interrupt, go on to the running program
 * meanwhile. A user message seatd puts in meanwhile is handed back unwritten, saying why, since seatd hands the
 * launcher nothing else, a question's answer among them, until it hears what became of the line. A fresh program that
 * took over and then stopped at once still cleared the conversation, so Desktop is given the echo and result alone. On
 * plain Claude the line goes to Claude Code, which clears natively.
 */

/**
 * How a seat ends when a clear's program stopped: the model it was for, the answer to the typed message, and whether
 * the fresh program took over first, so the conversation was cleared.
 */
interface ClearEnding {
  readonly model: string;
  readonly answer: readonly string[];
  readonly hasTakenOver: boolean;
}

interface ClearHooks {
  cancelScopeOf(argv: readonly string[]): string | undefined;
  watch(child: PipeChild): void;
  /** Ends the seat when the clear's program stopped, or neither it nor the one before started, telling Desktop `answer`. */
  settleFailed(line: string, ending: ClearEnding): void;
}

/** The model the fresh translator starts on: the one the session runs, or the translator's default. */
function modelOfSession(state: SwitchState): string {
  return (
    state.activeModel ?? modelOfArgs(state.initial.plainArgs) ?? `${state.activeSwitch?.prefix ?? ""}default`
  );
}

async function runClear(
  state: SwitchState,
  clear: TypedClear,
  hooks: ClearHooks & { onTakenOver(): void },
): Promise<SwapResult> {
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
    onTakenOver: hooks.onTakenOver,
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

/** Send the inquiry where the clear stood in stdin. Its private answer is evidence about this child alone. */
function askForDrain(state: SwitchState, clear: TypedClear): ControlDecision {
  const id = crypto.randomUUID();
  const reply = Promise.withResolvers<void>();
  const done = Promise.withResolvers<void>();
  const waiting = { uuid: clear.uuid, done, isDrained: false, cancel: (): void => undefined };
  state.clearWaiting = waiting;
  const forget = state.stdoutRelay?.absorbResponse(id, (line: string): void => {
    waiting.isDrained = isDrainReceipt(line);
    reply.resolve();
  });
  waiting.cancel = (): void => {
    forget?.();
    waiting.isDrained = false;
    reply.resolve();
  };
  return { inquiry: drainRequest(id), later: reply.promise };
}

/** What becomes of a user message from Desktop: a typed clear on a translator is run here; the rest go on. */
function decideTypedClear(state: SwitchState, line: string, hooks: ClearHooks): ControlDecision {
  const waiting = state.clearWaiting;
  // While a clear waits, a line's own uuid says whether it is that clear, so the others wait unparsed.
  if (waiting !== undefined && uuidOfUserLine(line) !== waiting.uuid) {
    return { later: waiting.done.promise };
  }
  const clear = typedClearOf(line);
  if (clear === undefined || state.activeSwitch === undefined) {
    if (clear !== undefined) {
      settleClear(state, clear);
    }
    return "pass";
  }
  if (state.stdoutRelay === undefined) {
    state.deps.err("seatd-pipe: the conversation was not cleared: translator output is not relayed.");
    return "consume";
  }
  if (waiting === undefined) {
    return askForDrain(state, clear);
  }
  if (!waiting.isDrained) {
    state.stdoutRelay.insertLine(
      notClearedFrame(clear, {
        oldId: state.sessionId ?? "",
        uuid: crypto.randomUUID(),
        reason:
          "The conversation was not cleared: the running program did not confirm that its queued work finished.",
      }),
    );
    settleClear(state, clear);
    return "consume";
  }
  state.openTurn?.confirmDrained();
  return clearSwapOf(state, clear, hooks);
}

/** The swap that runs a clear, and how the seat ends if it fails: cleared, if the fresh program took over first. */
function clearSwapOf(state: SwitchState, clear: TypedClear, hooks: ClearHooks): ControlDecision {
  let hasTakenOver = false;
  const onTakenOver = (): void => {
    hasTakenOver = true;
  };
  return {
    shouldSendLine: false,
    swap: async (): Promise<SwapResult> => {
      try {
        return await runClear(state, clear, { ...hooks, onTakenOver });
      } finally {
        settleClear(state, clear);
      }
    },
    onFailed: (): void => {
      settleClear(state, clear);
      const model = modelOfSession(state);
      // A fresh program that took over cleared the conversation, and the echo and result it owes say so.
      if (hasTakenOver) {
        hooks.settleFailed(clear.line, { model, answer: [], hasTakenOver });
        return;
      }
      const ids = { oldId: state.sessionId ?? "", uuid: crypto.randomUUID() };
      hooks.settleFailed(clear.line, { model, answer: [notClearedFrame(clear, ids, model)], hasTakenOver });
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

/** What seatd's sender is told of a line handed back while a clear waits. */
const CLEAR_RUNS_FIRST: string =
  "a /clear typed in the session runs first, once its running turn ends, and this would have gone to the conversation it clears; nothing of it was written, so send it again once the clear has run";

/** Why a user message cannot go to the program now: a clear typed before it and not yet run. */
function whyUserLinesWait(state: SwitchState): string | undefined {
  if (state.clearWaiting === undefined) {
    return undefined;
  }
  return CLEAR_RUNS_FIRST;
}

export type { ClearEnding, ClearHooks };
export { decideTypedClear, payOnInitialize, whyUserLinesWait };
