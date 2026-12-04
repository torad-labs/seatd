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

/** A lone active turn may be interrupted. A switch waiting for queued work leaves the relay free for controls. */
function afterQueuedTurns(state: SwitchState, line: string): Later | undefined {
  const watch = state.openTurn;
  if (watch === undefined || !watch.isTurnOpen()) {
    return undefined;
  }
  if (state.waitingSwap === undefined && !watch.hasQueuedMessages()) {
    return undefined;
  }
  state.waitingSwap ??= { line, reason: SWITCH_RUNS_FIRST, done: Promise.withResolvers<void>() };
  return { later: watch.waitUntilIdle() };
}

function finishSwapWait(state: SwitchState, line: string): void {
  const waiting = state.waitingSwap;
  if (waiting?.line === line) {
    state.waitingSwap = undefined;
    waiting.drain?.cancel();
    waiting.done.resolve();
  }
}

export { afterQueuedTurns, behindSwap, finishSwapWait };
