import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import {
  EMPTY_USAGE,
  hasNonZeroUsage,
  type PromptUsage,
  stopReasonOf,
  unusableReasonOf,
  usageOfPromptResult,
} from "./acp-control.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { errorResultFrame } from "./acp-frames.policy.ts";
import {
  confirmInboxPrompt,
  finishInboxPrompt,
  isPromptNotAdmitted,
  persistInboxDrop,
  readSettled,
  stillAdmitted,
} from "./acp-inbox-cancel.service.ts";
import type { TurnEnding } from "./acp-interaction.service.ts";
import type { TurnOutcome } from "./acp-interaction.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { contextUsedOf, noteStepUsage } from "./acp-session-context.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { settleSteersAtTurnEnd } from "./acp-steer-read.service.ts";
import { isPersonsMessage } from "./acp-stop-unsent.service.ts";
import { isNativeEndTurn } from "./acp-turn-end.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

/* A Desktop turn's result: its usage, and the result line that ends the turn for Desktop. */

/** The message the action runner has taken got its result: a Stop from now on is no longer its turn's. */
function noteAnswered(state: AcpSessionState, uuid: string): void {
  if (state.dispatching?.entry.uuid === uuid) {
    state.dispatching.phase = "answered";
  }
}

async function resolveTurnUsage(
  state: AcpSessionState,
  live: LiveSession,
  result: JsonRecord,
): Promise<PromptUsage> {
  const fromAcp = usageOfPromptResult(result);
  if (fromAcp.promptTokens !== undefined || hasNonZeroUsage(fromAcp.usage)) {
    state.lastUsage = fromAcp.usage;
    return fromAcp;
  }
  const fromTranscript = await state.deps.readAgyUsage?.(live.acpSessionId).catch((error: unknown) => {
    state.deps.log(`seatd-pipe: could not read agy turn usage: ${describeError(error)}`);
  });
  if (fromTranscript !== undefined && hasNonZeroUsage(fromTranscript)) {
    noteStepUsage(state, fromTranscript);
    return { usage: fromTranscript };
  }
  return fromAcp;
}

/**
 * How a person's turn that `agy` answered with `answer` ended, for the interaction trace. Only `agy`'s own `end_turn`,
 * or the reply its transcript recorded ending the turn (`turnAnswer`), is a success; a stop is an interruption, and
 * any other stop reason leaves the turn's work incomplete.
 */
function turnOutcomeOf(answer: AcpAnswer): Pick<TurnEnding, "outcome" | "stopReason" | "isOpenerRefused"> {
  if (answer.kind === "ended") {
    return { outcome: "lost", stopReason: undefined };
  }
  if (answer.kind === "refused") {
    return { outcome: "failed", stopReason: undefined, isOpenerRefused: isPromptNotAdmitted(answer) };
  }
  const stopReason = stopReasonOf(answer.result);
  let outcome: TurnOutcome = "incomplete";
  if (stopReason === "end_turn") {
    outcome = "succeeded";
  } else if (stopReason === "cancelled") {
    outcome = "interrupted";
  } else if (stopReason === "refusal") {
    outcome = "failed";
  }
  return { outcome, stopReason };
}

/**
 * `agy` finished the turn on its own `end_turn`, having read every prompt it held: that answer is its word that each
 * entered the turn (`watchFinish`). A turn ended at the reply, or by a stop, says nothing of what `agy` read, and one
 * whose prompt `agy` failed waits to be given again: it is the turn's that runs it.
 */
function confirmReadAtFinish(state: AcpSessionState, live: LiveSession): void {
  if (!state.steer.isFinishedByAgy) {
    return;
  }
  const isGivenAgain = (uuid: string): boolean =>
    state.queuedActions.some(
      (action) => action.kind === "user" && action.uuid === uuid && action.isHeldByAgy !== true,
    );
  for (const uuid of state.steer.readAtFinish) {
    if (!isGivenAgain(uuid)) {
      state.interaction.confirm(live.connection, { input: uuid, evidence: "protocol" });
    }
  }
}

/**
 * On SIGTERM agy 1.6.1 answers the newest prompt with a bare end_turn, records a cancelled planner step
 * and closes stdout, without reading the steer. Give the watch its usual read-settle window in this one
 * ambiguous case. Neither missing usage, cancellation nor EOF alone overturns a native acknowledgment.
 */
async function settledAnswer(
  state: AcpSessionState,
  input: { readonly live: LiveSession; readonly answer: AcpAnswer },
): Promise<AcpAnswer> {
  const { answer, live } = input;
  const { steer } = state;
  if (
    answer.kind !== "result" ||
    !isNativeEndTurn(answer) ||
    answer.result.usage !== undefined ||
    !steer.isFinishedByAgy ||
    !(
      (steer.isAgyWatched && steer.unshown.some(isPersonsMessage)) ||
      Array.from(steer.readAtFinish).some((uuid) => steer.inboxPrompts.has(uuid))
    )
  ) {
    return answer;
  }
  steer.nextOutput = Promise.withResolvers<void>();
  try {
    await readSettled(state, answer, steer.nextOutput.promise);
  } finally {
    steer.nextOutput = undefined;
  }
  if (state.pendingDeadConnection !== live.connection || !steer.isPlannerCancelled) {
    return answer;
  }
  steer.isFinishedByAgy = false;
  steer.readAtFinish = new Set();
  return { kind: "ended" };
}

/** The opener's refusal stands. Its end_turn may only be a handoff, so use the turn's actual ending. */
function forwardInboxSettlement(
  state: AcpSessionState,
  target: PromiseWithResolvers<AcpAnswer>,
  answered: Promise<AcpAnswer>,
  ending: AcpAnswer,
): void {
  void answered.then(
    (settled: AcpAnswer): void => {
      if (isNativeEndTurn(settled)) {
        target.resolve(ending);
      } else {
        target.resolve(settled);
      }
    },
    (error: unknown): void => {
      state.deps.log(`seatd-pipe: prompt answer rejected while settling inbox: ${describeError(error)}`);
      target.resolve({ kind: "ended" });
    },
  );
}

/** A handoff is not a read. Give the transcript its normal late-read window after a Stop or loss. */
function settleInboxHandoffs(state: AcpSessionState, live: LiveSession, answer: AcpAnswer): void {
  const { inboxAtEnd, isFinishedByAgy, readAtFinish } = state.steer;
  const uncertain: InboxPrompt[] = [];
  for (const pending of inboxAtEnd) {
    if (stillAdmitted(state, pending)) {
      if (isFinishedByAgy && readAtFinish.has(pending.uuid)) {
        confirmInboxPrompt(state, pending.uuid);
      } else {
        uncertain.push(pending);
      }
    }
  }
  inboxAtEnd.clear();
  if (uncertain.length > 0) {
    trackImmediate(
      state,
      readSettled(state, answer).then(() => {
        for (const pending of uncertain) {
          finishInboxPrompt(state, pending, { live, isRejected: false });
        }
      }),
    );
  }
}

/** Ends the turn: its result, unless its message is the next turn again (`settleSteersAtTurnEnd`); false then. */
async function endPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  options: {
    readonly answer: AcpAnswer;
    readonly original: Promise<AcpAnswer>;
    readonly inboxAnswered: PromiseWithResolvers<AcpAnswer> | undefined;
    readonly uuid: string;
    readonly durationMs: number;
  },
): Promise<boolean> {
  const { durationMs } = options;
  const answer = await settledAnswer(state, { live, answer: options.answer });
  // The opener and every handoff must use the same verdict, after checking for shutdown.
  if (options.inboxAnswered !== undefined) {
    forwardInboxSettlement(state, options.inboxAnswered, options.original, answer);
  }
  confirmReadAtFinish(state, live);
  settleInboxHandoffs(state, live, answer);
  // What was given in the turn is shown, or run next, before the result says the turn ended. A message given again
  // that `agy` let go of unread once more is not answered: it is the next turn, and its result comes with that.
  if (settleSteersAtTurnEnd(state, live, { answer, uuid: options.uuid })) {
    state.interaction.endTurn(live.connection, {
      opener: options.uuid,
      outcome: "requeued",
      stopReason: turnOutcomeOf(answer).stopReason,
    });
    noteAnswered(state, options.uuid);
    return false;
  }
  state.interaction.endTurn(live.connection, { opener: options.uuid, ...turnOutcomeOf(answer) });
  const window = state.contextWindowOverride ?? live.roster.contextWindow;
  if (answer.kind === "result") {
    live.drawer.endTurn({
      userMessageUuid: options.uuid,
      stopReason: stopReasonOf(answer.result),
      error: undefined,
      durationMs,
      ...(await resolveTurnUsage(state, live, answer.result)),
      contextTokens: contextUsedOf(state),
      model: state.currentModel,
      window,
    });
    // Stopped after it was given back by an `agy` that was lost, it is in no turn that ends with this.
    state.interaction.settleInput(options.uuid, { status: "withdrawn", reason: "stopped" });
    noteAnswered(state, options.uuid);
    return true;
  }
  let detail = live.connection.lastWords();
  if (detail.length === 0) {
    detail = state.unusableReason ?? "";
  }
  const error = unusableReasonOf(answer, detail);
  // Given back by an `agy` that was lost, with none opened in its place, it is in no turn that ends with this.
  const failedAttempt = { durationMs, model: state.currentModel, window };
  state.interaction.settleInput(options.uuid, { status: "dropped", reason: error, failedAttempt });
  live.drawer.endTurn({
    userMessageUuid: options.uuid,
    stopReason: undefined,
    error,
    usage: EMPTY_USAGE,
    ...failedAttempt,
  });
  noteAnswered(state, options.uuid);
  return true;
}

async function reportUnavailableTurn(
  state: AcpSessionState,
  entry: QueuedUserAction,
  options: { readonly pending: InboxPrompt | undefined },
): Promise<void> {
  const { pending } = options;
  const sessionId = state.resumeSessionId ?? state.earlySessionId;
  const reason = state.unusableReason ?? "agy is unavailable";
  state.interaction.settleInput(entry.uuid, { status: "dropped", reason });
  if (pending !== undefined) {
    state.steer.inboxPrompts.delete(entry.uuid);
    await persistInboxDrop(state, { live: undefined, uuid: entry.uuid, reason: "inbox_rejected" });
  }
  if (entry.peerDelivery !== undefined) {
    entry.peerDelivery.drop(reason);
    return;
  }
  if (!state.isClosed) {
    state.deps.writeLine(
      errorResultFrame(
        // The session the seat last ran, once one opened; until then the one it was started as.
        { sessionId, uuid: () => state.deps.uuid() },
        reason,
        entry.uuid,
      ),
    );
  }
}

export { endPromptTurn, reportUnavailableTurn };
