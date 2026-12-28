import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import { discardUserTurnAttempt } from "./acp-turn-discard.service.ts";
import { textPastStep } from "./acp-turn-reply.policy.ts";
import { drawReplyTail, finishPendingReplyIfReady, persistFlushedTurn } from "./acp-turn-reply.service.ts";
import { isTypedTurn, queuedOriginOf } from "./acp-typed-turn.policy.ts";
import {
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  recordRecentTurnDedup,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";
import { resumeWatcher } from "./acp-wakeup-watching.service.ts";

/*
 * Finalizes user turns against `agy`'s transcript and queued host messages (`acp-wakeup.service.ts`): reconciles both
 * transcript watchers before the turn closes so any undrawn reply tail lands on that turn's own row, and tracks
 * waiting typed messages that let a settled reply close immediately.
 */

function handleHostMessageWaiting(state: WakeupState, isWaiting: boolean): void {
  if (state.session.isFinalizingTurn) {
    state.pendingPostTurnEvents.push({ kind: "message_waiting", isWaiting });
    return;
  }
  if (!isWaiting) {
    state.isMessageWaiting = false;
    return;
  }
  if (!state.session.isTurnRunning && state.selfTurnSource !== "none") {
    closeSelfTurn(state, "end_turn");
    return;
  }
  state.isMessageWaiting = state.session.isTurnRunning;
  finishPendingReplyIfReady(state);
}

function handleHostMessage(state: WakeupState, line: JsonRecord): void {
  if (line.seatdInbox !== true && isTypedTurn({ origin: queuedOriginOf(line) })) {
    state.isMessageWaiting = false;
  }
}

function flushFinalizingPlannerStep(
  state: WakeupState,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  const { live } = state.session;
  if (live === undefined) {
    return;
  }
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  if (step.isDiscarded === true) {
    const drawn = continuedTurnText(state);
    live.drawer.flushOpenMessage("pause_turn");
    persistFlushedTurn(state, live);
    discardUserTurnAttempt(state, drawn, step);
    return;
  }
  if (step.toolCalls.length > 0) {
    state.userTurnText = textPastStep(state.userTurnText, step.content);
    state.turnStepText = "";
    return;
  }
  if (step.isTruncated === true) {
    return;
  }
  state.turnStepText = step.content;
  state.session.interaction.replyStep(live.connection, step.content);
  const drawn = continuedTurnText(state);
  state.hasUserTurnTextOutput = false;
  drawReplyTail(state, live, { content: step.content, drawn, stepIndex: step.stepIndex });
}

async function finalizeBeforeTurnEnd(
  state: WakeupState,
  options?: { readonly isNativeReplyEnd?: boolean },
): Promise<void> {
  clearReplySettleTimer(state);
  state.isResumingTurn = true;
  state.isFinalizingWithReply = options?.isNativeReplyEnd === true;
  try {
    await state.watcher?.pollNow?.();
    await state.session.live?.connection.reconcileTranscript?.();
  } finally {
    state.isFinalizingWithReply = false;
    state.isResumingTurn = false;
  }
}

async function finishUserTurn(state: WakeupState): Promise<void> {
  clearReplySettleTimer(state);
  state.isMessageWaiting = false;
  const past = textPastStep(state.userTurnText, state.turnStepText);
  if (past.trim().length > 0) {
    recordRecentTurnDedup(state, past);
  } else {
    recordRecentTurnDedup(state, state.userTurnText);
  }
  state.turnStepText = "";
  state.userTurnText = "";
  state.hasUserTurnTextOutput = false;
  if (!state.session.isClosed && state.selfTurnSource === "none") {
    await resumeWatcher(state);
  }
}

export {
  finalizeBeforeTurnEnd,
  finishUserTurn,
  flushFinalizingPlannerStep,
  handleHostMessage,
  handleHostMessageWaiting,
};
