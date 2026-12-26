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

type WaitState = Pick<SwitchState, "waitingSwap" | "openTurn" | "stdoutRelay" | "sessionId" | "activeSwitch">;

/** A replacement retains its position among user messages and model selections, not among permission or withdrawal answers. */
function behindSwap(state: Pick<WaitState, "waitingSwap">, line: string): Later | undefined {
  const waiting = state.waitingSwap;
  if (waiting !== undefined && waiting.line !== line) {
    return { later: waiting.done.promise };
  }
  return undefined;
}

/**
 * What a model switch waits for before the program is replaced. A lone active turn may be interrupted, unless the
 * switch may not. A switch waiting for queued work leaves the relay free for controls.
 */
function afterQueuedTurns(
  state: SwitchState,
  line: string,
  { canInterrupt }: { readonly canInterrupt: boolean },
): Later | undefined {
  if (state.activeSwitch !== undefined && state.stdoutRelay !== undefined) {
    const drain = state.waitingSwap?.drain;
    if (drain === undefined) {
      return askForDrain(state, line, SWITCH_RUNS_FIRST, canInterrupt);
    }
    return afterDrain(state, drain.boundary);
  }
  if (!canInterrupt) {
    return untilStill(state, line);
  }
  const watch = state.openTurn;
  if (watch === undefined || !watch.isTurnOpen()) {
    return undefined;
  }
  if (state.waitingSwap === undefined && !watch.hasQueuedMessages()) {
    return undefined;
  }
  state.waitingSwap ??= { line, reason: SWITCH_RUNS_FIRST, done: Promise.withResolvers<void>() };
  return { ...askWhatIsRead(state), later: watch.waitUntilIdle() };
}

/**
 * Waits for a plain program to run no turn. One whose background work has just ended begins a turn by itself to say
 * so, which it has done once it answers something asked after that.
 */
function untilStill(state: SwitchState, line: string): Later | undefined {
  const { openTurn, waitingSwap } = state;
  if (waitingSwap === undefined) {
    const answered = Promise.withResolvers<void>();
    state.waitingSwap = { line, reason: SWITCH_RUNS_FIRST, done: Promise.withResolvers<void>() };
    return { ...askWhatIsRead(state, answered.resolve), later: answered.promise };
  }
  if (openTurn?.isTurnOpen() === true || openTurn?.hasTurnStarted() === true) {
    return { later: openTurn.waitUntilStill() };
  }
  return undefined;
}

/**
 * What a replacement still waits for once the translator answered the drain request. One that cannot confirm, such as
 * an older or external translator, answers the same each time, so it is replaced as plain Claude is: once the launcher
 * itself has read the end of every turn it was given.
 */
function afterDrain(state: Pick<SwitchState, "openTurn">, boundary: Boundary): Later | undefined {
  const watch = state.openTurn;
  if (boundary === "drained") {
    watch?.confirmDrained();
  } else if (boundary === "unconfirmed" && watch?.isTurnOpen() === true) {
    return { later: watch.waitUntilIdle() };
  }
  return undefined;
}

/**
 * A message can be over without the launcher having seen its echo or its result, and nothing more would come of it.
 * So the program is asked something harmless: it answers in the order it reads, and once it has, whatever was written
 * before is either still running or over.
 */
function askWhatIsRead(
  state: Pick<SwitchState, "stdoutRelay" | "openTurn">,
  onAnswered?: () => void,
): { readonly inquiry?: Uint8Array } {
  const { stdoutRelay, openTurn } = state;
  if (stdoutRelay === undefined || openTurn === undefined) {
    return {};
  }
  const id = crypto.randomUUID();
  const noteRead = openTurn.onceRead();
  stdoutRelay.absorbResponse(id, () => {
    noteRead();
    onAnswered?.();
  });
  const line = `{"type":"control_request","request_id":"${id}","request":{"subtype":"cancel_async_message","message_uuid":"${crypto.randomUUID()}"}}\n`;
  return { inquiry: new TextEncoder().encode(line) };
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
  // A clear that waited for the program's work keeps the lines held behind it.
  const done = state.waitingSwap?.done ?? Promise.withResolvers<void>();
  state.waitingSwap = { line, reason, done, drain };
  state.stdoutRelay?.absorbResponse(id, (answer: string): void => {
    drain.boundary = boundaryOf(answer);
    reply.resolve();
  });
  return { inquiry: drainRequest(id, canInterrupt), later: reply.promise };
}

function finishSwapWait(state: Pick<WaitState, "waitingSwap">, line: string): void {
  const waiting = state.waitingSwap;
  if (waiting?.line === line) {
    state.waitingSwap = undefined;
    waiting.drain?.cancel();
    waiting.done.resolve();
  }
}

function isTurnRunningIn(state: Pick<WaitState, "activeSwitch" | "openTurn">): boolean {
  if (state.activeSwitch !== undefined) {
    return state.openTurn?.hasTurnStarted() === true;
  }
  return state.openTurn?.isTurnOpen() === true;
}

function isWaitForSwitchOrClear(waitingSwap: SwitchState["waitingSwap"]): boolean {
  return (
    waitingSwap === undefined ||
    modelOfControlLine(waitingSwap.line) !== undefined ||
    typedClearOf(waitingSwap.line) !== undefined
  );
}

/**
 * Desktop's Stop while a model switch or a typed clear is in progress, in any of its waits (for the program before it
 * to finish its queued work, or for the new program's answer), or right after a wait resolved and before a queued
 * switch or held message left the relay's line (#173), and no turn runs: each message the person typed that is held
 * behind it is answered here as stopped, in the order sent, and no program is given it; the Stop goes on to whichever
 * program takes input now. The launcher answers, not the program the switch leaves the session on, which may be plain
 * Claude. The clear's own line is never answered: it was asked for before the Stop and finishes, and taking it out of
 * the hold would leave its wait never ended and every later message held for good. A Stop while a turn runs is that
 * turn's, and what is held runs after it. On a translator, a message it holds that `agy` has not been given yet is no
 * running turn: the translator's own Stop answers it as stopped (#159), so the Stop here reaches the held messages
 * too (#173). On a plain program, everything written to it has been given to it, so any message it holds is an open
 * turn. Undefined for any other line, or when none of this holds.
 */
function stopHeldMessages(state: WaitState, line: string): ControlDecision | undefined {
  const { openTurn, stdoutRelay, waitingSwap } = state;
  if (
    !isWaitForSwitchOrClear(waitingSwap) ||
    openTurn === undefined ||
    stdoutRelay === undefined ||
    isTurnRunningIn(state) ||
    !isStopLine(line)
  ) {
    return undefined;
  }
  let waitedFor: string | undefined;
  if (waitingSwap !== undefined) {
    waitedFor = typedMessageUuidOf(waitingSwap.line);
  }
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

export type { WaitState };
export { afterDrain, afterQueuedTurns, askForDrain, behindSwap, finishSwapWait, stopHeldMessages };
