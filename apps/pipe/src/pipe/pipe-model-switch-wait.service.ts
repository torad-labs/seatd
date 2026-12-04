import type { SwitchState } from "./pipe-model-switch-swap.types.ts";

const SWITCH_RUNS_FIRST =
  "the session is switching models after its queued messages finish; nothing of this line was written";

interface Later {
  readonly later: Promise<unknown>;
}

/** A replacement retains its position among user messages and model selections, not among permission or withdrawal answers. */
function behindSwap(state: SwitchState, line: string): Later | undefined {
  const waiting = state.waitingSwap;
  if (waiting !== undefined && waiting.line !== line) {
    return { later: waiting.done.promise };
  }
  return undefined;
}

/** Wait outside the relay writer so the controls needed to finish the old turn can still reach it. */
function afterOldTurns(state: SwitchState, line: string, reason: string): Later | undefined {
  const watch = state.openTurn;
  if (watch === undefined || !watch.isTurnOpen()) {
    return undefined;
  }
  state.waitingSwap ??= { line, reason, done: Promise.withResolvers<void>() };
  return { later: watch.waitUntilIdle() };
}

/** A lone active turn may be interrupted, but once a switch waited for queued work its results must reach Desktop. */
function afterQueuedTurns(state: SwitchState, line: string): Later | undefined {
  if (state.waitingSwap !== undefined || state.openTurn?.hasQueuedMessages() === true) {
    return afterOldTurns(state, line, SWITCH_RUNS_FIRST);
  }
  return undefined;
}

function finishSwapWait(state: SwitchState, line: string): void {
  const waiting = state.waitingSwap;
  if (waiting?.line === line) {
    state.waitingSwap = undefined;
    waiting.done.resolve();
  }
}

export { afterOldTurns, afterQueuedTurns, behindSwap, finishSwapWait };
