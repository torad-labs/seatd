import type { SwitchState, UnansweredSwitch } from "./pipe-model-switch-swap.types.ts";
import { finishSwapWait } from "./pipe-model-switch-wait.service.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import type { ControlDecision, SwapResult } from "./pipe-relay.types.ts";

/*
 * What a model switch's replacement makes of the line it was started for (32-pipe-seats.md section 2.1). The
 * replacement runs in the seat once it starts, but the switch stands only once it accepts the line. Until it answers,
 * the session's messages and other switches wait while Desktop's other requests and answers go on to it. A refusal
 * takes the seat back to the program the switch replaced, as a replacement that cannot start does, so Desktop, told
 * the switch failed by the replacement's own answer, and the program that runs agree.
 */

const ANSWER_FIRST =
  "the session is switching models and its new program has not answered the switch yet; nothing of this line was written";
const UNSTARTED_EXIT = { code: 1, signal: undefined } as const;

/**
 * Has the seat wait for the replacement's answer to `line` when the program's answers are read and `line` asks for
 * one; false when neither, and the switch stands as made.
 */
function awaitAnswer(state: SwitchState, line: string, goBack: () => Promise<SwapResult>): boolean {
  const watch = state.openTurn;
  if (watch === undefined || seatLineOf(line).kind !== "request") {
    return false;
  }
  const answered = Promise.withResolvers<void>();
  const unanswered: UnansweredSwitch = { line, answered: answered.promise, isRefused: false, goBack };
  watch.onAccepted(line, {
    accept: (): void => answered.resolve(),
    refuse: (): void => {
      unanswered.isRefused = true;
      answered.resolve();
    },
  });
  state.unanswered = unanswered;
  state.waitingSwap ??= { line, reason: ANSWER_FIRST, done: Promise.withResolvers<void>() };
  return true;
}

/** Once `line` went to the replacement: what it waits for before it is decided again; undefined when nothing. */
function untilAnswered(state: SwitchState, line: string): Promise<void> | undefined {
  if (state.unanswered?.line === line) {
    return state.unanswered.answered;
  }
  return undefined;
}

/** The swap for `line` is over: what waits behind it goes on, unless the replacement has yet to answer `line`. */
function finishUnlessUnanswered(state: SwitchState, line: string): void {
  if (state.unanswered?.line !== line) {
    finishSwapWait(state, line);
  }
}

/** The program the seat went back to could not start: the session ends, the switch's refusal already told. */
function endUnreturned(state: SwitchState): void {
  state.finished.resolve(state.failedExit ?? UNSTARTED_EXIT);
}

/**
 * `line` decided again once the replacement answered it: an accepted switch stands and nothing more is written; a
 * refused one takes the seat back to the program it replaced. Undefined for any other line.
 */
function decideAnswered(state: SwitchState, line: string): ControlDecision | undefined {
  const { unanswered } = state;
  if (unanswered?.line !== line) {
    return undefined;
  }
  state.unanswered = undefined;
  if (!unanswered.isRefused) {
    finishSwapWait(state, line);
    return "consume";
  }
  return {
    swap: () => unanswered.goBack().finally(() => finishSwapWait(state, line)),
    onFailed: (): void => endUnreturned(state),
  };
}

/**
 * A held line the relay never wrote, as when input closed first: Desktop is told of it, except of a switch line
 * waiting for its answer, which was written and is answered by the program that has it.
 */
function settleHeldUnwritten(state: SwitchState, line: string, isTerminal: boolean): void {
  finishSwapWait(state, line);
  if (state.unanswered?.line === line) {
    state.unanswered = undefined;
    return;
  }
  state.openTurn?.onHeldUnwritten(line, isTerminal);
}

export { awaitAnswer, decideAnswered, finishUnlessUnanswered, settleHeldUnwritten, untilAnswered };
