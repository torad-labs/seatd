import { settleFailedSwap } from "./pipe-model-switch-span.service.ts";
import type { AnswerWait, SwitchState, UnansweredSwitch } from "./pipe-model-switch-swap.types.ts";
import { finishSwapWait } from "./pipe-model-switch-wait.service.ts";
import { seatLineOf } from "./pipe-open-turn.policy.ts";
import { endedUnansweredWords } from "./pipe-open-turn-words.policy.ts";
import type { ControlDecision, SwapResult } from "./pipe-relay.types.ts";
import { describeError } from "./pipe-relay-framing.policy.ts";
import { endConsent } from "./pipe-switch-consent.service.ts";

/*
 * What a model switch's replacement makes of the line it was started for (docs/architecture.md section 2.1). The
 * replacement runs in the seat once it starts, but the switch stands only once it accepts the line. Until it answers,
 * the session's messages and other switches wait while Desktop's other requests and answers go on to it. A refusal,
 * the replacement ending before it answers, or a write to its input failing while it has not answered, takes the seat
 * back to the program the switch replaced, as a replacement that cannot start does, so Desktop, told once that the
 * switch failed, and the program that runs agree. A Stop while no turn runs answers the person's messages held
 * meanwhile as stopped, and they run nowhere (`pipe-model-switch-wait.service.ts`, #119).
 */

const ANSWER_FIRST =
  "the session is switching models and its new program has not answered the switch yet; nothing of this line was written";
const UNSETTLED_EXIT = { code: 1, signal: undefined } as const;

/**
 * Has the seat wait for the replacement's answer to `line` when the program's answers are read and `line` asks for
 * one; false when neither, and the switch stands as made.
 */
function awaitAnswer(state: SwitchState, line: string, wait: AnswerWait): boolean {
  const watch = state.openTurn;
  const asked = seatLineOf(line);
  if (watch === undefined || asked.kind !== "request") {
    return false;
  }
  const candidate = state.current;
  const answered = Promise.withResolvers<void>();
  const unanswered: UnansweredSwitch = {
    ...wait,
    line,
    requestId: asked.requestId,
    fate: "unanswered",
    answered: answered.promise,
    settle: (fate: UnansweredSwitch["fate"]): void => {
      if (unanswered.fate !== "unanswered") {
        return;
      }
      try {
        if (fate === "accepted" && state.current === candidate) {
          candidate.commitDriver?.();
        }
        unanswered.fate = fate;
      } catch (error) {
        // The program accepted the switch but its durable authority is
        // indeterminate. Neither releasing input nor replaying it is safe.
        unanswered.fate = "refused";
        state.deps.err(`seatd-pipe: cannot commit replacement: ${describeError(error)}`);
        state.onTerminal?.();
        forgetAnswer(state, line);
        endWithNeither(state, line, wait.model);
      } finally {
        answered.resolve();
      }
    },
  };
  watch.onAccepted(line, {
    accept: (): void => unanswered.settle("accepted"),
    refuse: (): void => unanswered.settle("refused"),
  });
  state.unanswered = unanswered;
  const waiting = state.waitingSwap;
  if (waiting?.line === line) {
    // A switch that first waited for queued turns now waits for its answer: what is handed back says so.
    state.waitingSwap = { ...waiting, reason: ANSWER_FIRST };
  } else {
    state.waitingSwap ??= { line, reason: ANSWER_FIRST, done: Promise.withResolvers<void>() };
  }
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

/** The switch `line` went no further, as when it could not be written: nothing waits for its answer. */
function forgetAnswer(state: SwitchState, line: string): void {
  if (state.unanswered?.line === line) {
    state.unanswered = undefined;
  }
  finishSwapWait(state, line);
}

/** The program the seat went back to could not start: the session ends, and Desktop is told neither could go on. */
function endWithNeither(state: SwitchState, line: string, model: string): void {
  void settleFailedSwap(state, line, { model, by: "modelChange", hasNoWayBack: true }).catch(
    (error: unknown) => {
      state.deps.err(
        `seatd-pipe: failed to end the session after the switch to ${model}: ${describeError(error)}`,
      );
      state.finished.resolve(state.failedExit ?? UNSETTLED_EXIT);
    },
  );
}

/**
 * The held switch, matched by its request id, decided again once the replacement answered it: an accepted switch
 * stands and nothing more is written; a refused one takes the seat back to the program it replaced. A line asking the
 * same before the answer waits for it. Undefined for any other line.
 */
function decideAnswered(state: SwitchState, line: string): ControlDecision | undefined {
  const { unanswered } = state;
  const asked = seatLineOf(line);
  if (unanswered === undefined || asked.kind !== "request" || asked.requestId !== unanswered.requestId) {
    return undefined;
  }
  if (unanswered.fate === "unanswered") {
    return { later: unanswered.answered };
  }
  if (unanswered.fate === "accepted") {
    state.unanswered = undefined;
    finishSwapWait(state, line);
    return "consume";
  }
  return {
    swap: (): Promise<SwapResult> => {
      // Cleared only as the way back begins, so the replacement's end meanwhile is not taken as the session's.
      state.unanswered = undefined;
      return unanswered.goBack().finally(() => finishSwapWait(state, line));
    },
    onFailed: (): void => endWithNeither(state, line, unanswered.model),
  };
}

/** Once the replacement's output is read: one that still has not answered the switch never took it; Desktop told so. */
function refuseIfUnanswered(state: SwitchState, unanswered: UnansweredSwitch): void {
  if (unanswered.fate === "unanswered") {
    state.openTurn?.rejectControl(unanswered.line, endedUnansweredWords(unanswered.model));
    unanswered.settle("refused");
  }
}

async function settleOnEnd(state: SwitchState, unanswered: UnansweredSwitch, end: () => void): Promise<void> {
  await state.openTurn?.untilOutputRead();
  if (unanswered.fate === "accepted" || state.unanswered !== unanswered) {
    end();
    return;
  }
  unanswered.endIfDropped = end;
  refuseIfUnanswered(state, unanswered);
}

async function settleWriteFailure(state: SwitchState, unanswered: UnansweredSwitch): Promise<void> {
  await state.openTurn?.untilOutputRead();
  if (state.unanswered !== unanswered) {
    return;
  }
  refuseIfUnanswered(state, unanswered);
}

/**
 * A write to the running program's input failed. While a model switch's replacement has not answered its switch, the
 * program is not taking input and never took the switch: once its output is read, in case that output accepted the
 * switch, the seat goes back to the program it replaced, Desktop told once that the switch failed, as when the
 * program ends before answering. Once the switch is refused already, the relay stays open for the way back to start.
 * False when the switch was accepted or none waits for it; the relay then closes as any failed write does.
 */
function goBackOnWriteFailure(state: SwitchState): boolean {
  const { unanswered } = state;
  if (unanswered === undefined || unanswered.fate === "accepted") {
    return false;
  }
  if (unanswered.fate === "unanswered") {
    void settleWriteFailure(state, unanswered).catch((error: unknown) => {
      state.deps.err(
        `seatd-pipe: failed to settle the switch to ${unanswered.model} after a failed write: ${describeError(error)}`,
      );
    });
  }
  return true;
}

/**
 * The running program ended. When it is a switch's replacement that had not answered the switch, the seat goes back
 * as from a refusal once its output is read, unless that output accepted the switch or nothing waits for the answer
 * any more; then `end` ends the session, as any program's end does. False when no switch waits for an answer.
 */
function goBackOnEnd(state: SwitchState, end: () => void): boolean {
  const { unanswered } = state;
  if (unanswered === undefined) {
    return false;
  }
  void settleOnEnd(state, unanswered, end).catch((error: unknown) => {
    state.deps.err(`seatd-pipe: failed to settle the switch to ${unanswered.model}: ${describeError(error)}`);
    end();
  });
  return true;
}

/**
 * A held line the relay never wrote, as when input closed first: Desktop is told of it, except of a switch line
 * waiting for its answer, which was written and is answered by the program that has it; should that program have
 * ended, so does the session.
 */
function settleHeldUnwritten(state: SwitchState, line: string, isTerminal: boolean): void {
  finishSwapWait(state, line);
  endConsent(state, line);
  const { unanswered } = state;
  if (unanswered?.line === line) {
    state.unanswered = undefined;
    unanswered.endIfDropped?.();
    return;
  }
  if (state.passedOver.delete(line)) {
    return;
  }
  state.openTurn?.onHeldUnwritten(line, isTerminal);
}

export {
  awaitAnswer,
  decideAnswered,
  finishUnlessUnanswered,
  forgetAnswer,
  goBackOnEnd,
  goBackOnWriteFailure,
  settleHeldUnwritten,
  untilAnswered,
};
