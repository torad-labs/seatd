import { type Boundary, boundaryOf, drainRequest } from "../translator-drain.policy.ts";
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
function afterQueuedTurns(state: SwitchState, line: string): Later | "consume" | undefined {
  if (state.activeSwitch !== undefined && state.stdoutRelay !== undefined) {
    const drain = state.waitingSwap?.drain;
    if (drain === undefined) {
      return askForDrain(state, line, SWITCH_RUNS_FIRST, true);
    }
    if (drain.boundary === "unconfirmed") {
      state.openTurn?.rejectControl(
        line,
        "The model was not changed: the running program did not confirm it was safe to stop.",
      );
      finishSwapWait(state, line);
      return "consume";
    }
    if (drain.boundary === "drained") {
      state.openTurn?.confirmDrained();
    }
    return undefined;
  }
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

/** Install the private filter before the inquiry goes to the child. It remains through terminal stdout drain. */
function askForDrain(
  state: SwitchState,
  line: string,
  reason: string,
  canInterrupt: boolean,
): Later & { readonly inquiry: Uint8Array } {
  const id = crypto.randomUUID();
  const reply = Promise.withResolvers<void>();
  const drain: { boundary: Boundary; cancel(): void } = { boundary: "unconfirmed", cancel: reply.resolve };
  state.waitingSwap = { line, reason, done: Promise.withResolvers<void>(), drain };
  state.stdoutRelay?.absorbResponse(id, (answer: string): void => {
    drain.boundary = boundaryOf(answer);
    reply.resolve();
  });
  return { inquiry: drainRequest(id, canInterrupt), later: reply.promise };
}

function finishSwapWait(state: SwitchState, line: string): void {
  const waiting = state.waitingSwap;
  if (waiting?.line === line) {
    state.waitingSwap = undefined;
    waiting.drain?.cancel();
    waiting.done.resolve();
  }
}

export { afterQueuedTurns, askForDrain, behindSwap, finishSwapWait };
