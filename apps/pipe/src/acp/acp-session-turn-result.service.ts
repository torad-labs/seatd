import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import {
  CLOSED_BEFORE_ANSWER,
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
  persistInboxDrop,
  readSettled,
  stillAdmitted,
} from "./acp-inbox-cancel.service.ts";
import type { TurnEnding } from "./acp-interaction.service.ts";
import type { TurnOutcome } from "./acp-interaction.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { settleAnsweredPeers } from "./acp-peer-marks.service.ts";
import { contextUsedOf, noteStepUsage } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { settleSteersAtTurnEnd } from "./acp-steer-read.service.ts";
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
  const fromDriver = usageOfPromptResult(result);
  if (fromDriver.promptTokens !== undefined || hasNonZeroUsage(fromDriver.usage)) {
    state.lastUsage = fromDriver.usage;
    return fromDriver;
  }
  const fromTranscript = await state.deps.readAgyUsage?.(live.agySessionId).catch((error: unknown) => {
    state.deps.log(`seatd-pipe: could not read agy turn usage: ${describeError(error)}`);
  });
  if (fromTranscript !== undefined && hasNonZeroUsage(fromTranscript)) {
    noteStepUsage(state, fromTranscript);
    return { usage: fromTranscript };
  }
  return fromDriver;
}

/**
 * How a person's turn that `agy` answered with `answer` ended, for the interaction trace. Only `agy`'s own `end_turn`,
 * or the reply its transcript recorded ending the turn (`turnAnswer`), is a success; a stop is an interruption.
 */
function turnOutcomeOf(answer: AgentAnswer): Pick<TurnEnding, "outcome" | "stopReason" | "isOpenerRefused"> {
  if (answer.kind === "ended") {
    return { outcome: "lost", stopReason: undefined };
  }
  if (answer.kind === "refused") {
    return { outcome: "failed", stopReason: undefined, isOpenerRefused: answer.isUngiven };
  }
  const stopReason = stopReasonOf(answer.result);
  let outcome: TurnOutcome = "interrupted";
  if (stopReason === "end_turn") {
    outcome = "succeeded";
  }
  return { outcome, stopReason };
}

/**
 * `agy` finished the turn on its own `end_turn`, having read every prompt it held: that answer is its word that each
 * entered the turn (`watchFinish`). A turn ended at the reply, or by a stop, says nothing of what `agy` read, and one
 * whose prompt `agy` failed waits to be given again: it is the turn's that runs it.
 */
function confirmReadAtFinish(state: AcpSessionState, live: LiveSession): void {
  if (!state.steer.hasFinished) {
    return;
  }
  const isGivenAgain = (uuid: string): boolean =>
    state.queuedActions.some(
      (action) => action.kind === "user" && action.uuid === uuid && action.isGivenAgain !== true,
    );
  for (const uuid of state.steer.readAtFinish) {
    if (!isGivenAgain(uuid)) {
      state.interaction.confirm(live.connection, { input: uuid, evidence: "protocol" });
    }
  }
}

function isStopped(answer: AgentAnswer): boolean {
  return answer.kind === "result" && stopReasonOf(answer.result) === "cancelled";
}

/** A handoff is not a read. Give the transcript its normal late-read window after a Stop or loss. */
async function settleInboxHandoffs(
  state: AcpSessionState,
  live: LiveSession,
  answer: AgentAnswer,
  opener: string,
): Promise<void> {
  const { hasFinished, inboxAtEnd, inboxByRead, inboxPrompts, readAtFinish } = state.steer;
  const uncertain: InboxPrompt[] = [];
  for (const pending of inboxAtEnd) {
    if (stillAdmitted(state, pending)) {
      if (hasFinished && readAtFinish.has(pending.uuid)) {
        confirmInboxPrompt(state, pending.uuid);
      } else {
        uncertain.push(pending);
      }
    }
  }
  inboxAtEnd.clear();
  // A failed steer owns its own read window even when a different prompt finished with usage.
  // Join that window before the trace seals its contributors or the launcher flushes the transcript.
  const reads = [...inboxByRead]
    .filter((uuid) => uuid !== opener || !isStopped(answer))
    .flatMap((uuid) => inboxPrompts.get(uuid)?.settling ?? []);
  if (uncertain.length > 0) {
    reads.push(readSettled(state, answer));
  }
  await Promise.all(reads);
  for (const pending of uncertain) {
    finishInboxPrompt(state, pending, live);
  }
}

/** Why the turn has no result: the session closed first, or what `agy` said as it refused the prompt or exited. */
function failureOf(state: AcpSessionState, live: LiveSession, answer: AgentAnswer): string {
  if (state.isClosed && answer.kind === "ended") {
    return CLOSED_BEFORE_ANSWER;
  }
  let detail = live.connection.lastWords();
  if (detail.length === 0) {
    detail = state.unusableReason ?? "";
  }
  return unusableReasonOf(answer, detail);
}

/** Ends the turn: its result, unless its message is the next turn again (`settleSteersAtTurnEnd`); false then. */
async function endPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  options: {
    readonly answer: AgentAnswer;
    readonly uuid: string;
    readonly durationMs: number;
  },
): Promise<boolean> {
  const { answer, durationMs } = options;
  await settleAnsweredPeers(state, live, answer);
  const opener = state.steer.inboxPrompts.get(options.uuid);
  if (opener !== undefined && opener.settling === undefined) {
    state.steer.inboxAtEnd.add(opener);
  }
  if (state.steer.inboxAtEnd.size > 0 || state.steer.inboxByRead.size > 0) {
    await settleInboxHandoffs(state, live, answer, options.uuid);
  }
  confirmReadAtFinish(state, live);
  // What was given in the turn is shown, or run next, before the result says the turn ended. A message given again
  // that `agy` let go of unread once more is not answered: it is the next turn, and its result comes with that.
  if (settleSteersAtTurnEnd(state, live, { answer, uuid: options.uuid })) {
    state.interaction.endTurn(live.connection, {
      opener: options.uuid,
      outcome: "requeued",
      stopReason: turnOutcomeOf(answer).stopReason,
    });
    live.drawer.breakOff({ isLost: answer.kind === "ended" });
    noteAnswered(state, options.uuid);
    return false;
  }
  state.interaction.endTurn(live.connection, { opener: options.uuid, ...turnOutcomeOf(answer) });
  const window = live.roster.contextWindow;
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
  const error = failureOf(state, live, answer);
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
