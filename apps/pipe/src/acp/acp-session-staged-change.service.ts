import { CLOSED_BEFORE_ANSWER } from "./acp-control.policy.ts";
import { controlError, controlOk } from "./acp-control-frames.policy.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { noteCloseAnswer } from "./acp-session-pending-controls.service.ts";
import { tellSettings } from "./acp-session-settings-told.service.ts";

/** How a change is answered, once. */
interface ChangeAnswer {
  readonly requestId: string;
  taken(): void;
  refused(reason: string): void;
}

/** A change answered as itself: done, or an error that says why. */
function answerOf(state: AcpSessionState, requestId: string): ChangeAnswer {
  return {
    requestId,
    taken: (): void => state.deps.writeLine(controlOk(requestId)),
    refused: (reason: string): void => state.deps.writeLine(controlError(requestId, reason)),
  };
}

/** A model or effort the session now holds, for an `agy` that has yet to be started with it. */
interface StagedChange {
  /** Puts back what the session held before the change. */
  restore(): void;
  /** Why the change does not hold in an `agy` that opened; undefined when it does. */
  refusalAfterOpen?(): string | undefined;
}

async function openAndAnswer(
  state: AcpSessionState,
  answer: ChangeAnswer,
  staged: StagedChange,
): Promise<void> {
  let revived: Awaited<ReturnType<AcpSessionState["ensureLive"]>>;
  try {
    revived = await state.ensureLive(state.lastParsedMcp);
  } catch (error: unknown) {
    // The caller answers the failure. An open that threw left no `agy` adopted, so the session must not keep a
    // change Desktop is told failed.
    const refusal = staged.refusalAfterOpen?.();
    staged.restore();
    if (state.isClosed) {
      answer.refused(refusal ?? CLOSED_BEFORE_ANSWER);
      return;
    }
    throw error;
  }
  if (state.isClosed) {
    // A level `agy` already refused is answered with what it said, even when the close cut the rest of the open
    // short: the answer is known, and "closed before agy answered" would hide it.
    answer.refused(staged.refusalAfterOpen?.() ?? CLOSED_BEFORE_ANSWER);
    return;
  }
  if (revived === undefined) {
    staged.restore();
    answer.refused(state.unusableReason ?? "agy is unavailable");
    return;
  }
  const refusal = staged.refusalAfterOpen?.();
  if (refusal !== undefined) {
    answer.refused(refusal);
    return;
  }
  answer.taken();
}

/**
 * Starts `agy` with the change the session holds, and answers what that open found. A session closed while this open
 * is still taking `agy` in tells Desktop what `agy` refused, once it is known; that reason is this request's alone, and
 * goes with its answer.
 */
async function answerByOpening(
  state: AcpSessionState,
  answer: ChangeAnswer,
  staged: StagedChange,
): Promise<void> {
  const release = noteCloseAnswer(state, answer.requestId, (): string | undefined =>
    staged.refusalAfterOpen?.(),
  );
  try {
    await openAndAnswer(state, answer, staged);
  } finally {
    release();
  }
}

/**
 * A change made while no `agy` is connected. Before `initialize` it is a launch flag, kept for the open to come: no
 * `agy` has opened, and no open has failed, whether it returned none or threw (`ensureLiveSession` keeps its reason).
 * After it, `agy` is started with the change at once and the reply is what that open found: a change that lets a
 * failed open succeed is taken (a session whose `agy` ended, or never opened, is switched like any other), and one
 * `agy` refuses again is not acknowledged and says why.
 */
async function applyWithoutAgent(
  state: AcpSessionState,
  answer: ChangeAnswer,
  staged: StagedChange,
): Promise<void> {
  if (state.unusableReason === undefined && !state.hasEmittedSystemInit) {
    tellSettings(state);
    answer.taken();
    return;
  }
  await answerByOpening(state, answer, staged);
}

/** The session holds `model` from now; the change returned puts back the one before. */
function stageModel(state: AcpSessionState, model: string): StagedChange {
  const previous = state.currentModel;
  state.currentModel = model;
  return {
    restore: (): void => {
      state.currentModel = previous;
    },
  };
}

/** The session holds `effort` from now; an `agy` that opens without taking it leaves the session holding none. */
function stageEffort(state: AcpSessionState, effort: string): StagedChange {
  const previous = state.currentEffort;
  state.currentEffort = effort;
  return {
    restore: (): void => {
      state.currentEffort = previous;
    },
    refusalAfterOpen: (): string | undefined => {
      if (state.currentEffort === effort) {
        return undefined;
      }
      // Only `agy`'s words about this very level: a refusal of another one is not this change's reason.
      let said = "it runs at the level it has";
      if (state.effortRefusal?.effort === effort) {
        said = state.effortRefusal.message;
      }
      return `agy did not take effort ${effort}: ${said}`;
    },
  };
}

export type { ChangeAnswer, StagedChange };
export { answerOf, applyWithoutAgent, stageEffort, stageModel };
