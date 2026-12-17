import { type Boundary, boundaryOf, drainRequest } from "../translator-drain.policy.ts";
import { typedClearOf } from "./pipe-clear.policy.ts";
import { isStopLine, stoppedResultLine, typedMessageUuidOf } from "./pipe-held-stop.policy.ts";
import { modelOfControlLine } from "./pipe-model-switch.policy.ts";
import type { SwitchState } from "./pipe-model-switch-swap.types.ts";
import type { ControlDecision } from "./pipe-relay.types.ts";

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

/**
 * Desktop's Stop while a model switch or a typed clear is in progress, in any of its waits (for the program before it
 * to finish its queued work, or for the new program's answer), and no turn runs: each message the person typed that
 * is held behind it is answered here as stopped, in the order sent, and no program is given it; the Stop goes on to
 * whichever program takes input now. The launcher answers, not the program the switch leaves the session on, which may
 * be plain Claude. The clear's own line is never answered: it was asked for before the Stop and finishes, and taking
 * it out of the hold would leave its wait never ended and every later message held for good. A Stop while a turn runs
 * is that turn's, and what is held runs after it. Undefined for any other line, or when none of this holds.
 */
function stopHeldMessages(state: SwitchState, line: string): ControlDecision | undefined {
  const { openTurn, stdoutRelay, waitingSwap } = state;
  if (
    waitingSwap === undefined ||
    (modelOfControlLine(waitingSwap.line) === undefined && typedClearOf(waitingSwap.line) === undefined) ||
    openTurn === undefined ||
    stdoutRelay === undefined ||
    openTurn.isTurnOpen() ||
    !isStopLine(line)
  ) {
    return undefined;
  }
  const waitedFor = typedMessageUuidOf(waitingSwap.line);
  return {
    answersHeld: (held: string): boolean => {
      const userMessageUuid = typedMessageUuidOf(held);
      if (userMessageUuid === undefined || userMessageUuid === waitedFor) {
        return false;
      }
      const sessionId = stdoutRelay.sessionId() ?? state.sessionId ?? "";
      stdoutRelay.insertLine(stoppedResultLine({ userMessageUuid, sessionId, uuid: crypto.randomUUID() }));
      return true;
    },
  };
}

export { afterQueuedTurns, askForDrain, behindSwap, finishSwapWait, stopHeldMessages };
