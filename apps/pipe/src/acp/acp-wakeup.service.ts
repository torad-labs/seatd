import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { observePromptRead } from "./acp-inbox-cancel.service.ts";
import { withdrawReadSteer } from "./acp-inbox-steer.service.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { backgroundedToolOf } from "./acp-open-tools.policy.ts";
import { forgetContextSize, noteStepUsage } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import {
  finishPendingReplyIfReady,
  flushUserTurnPlannerStep,
  handleHostMessageWaiting,
  isLateReplyRepeat,
  onUserTurnAcpUpdate,
} from "./acp-turn-reply.service.ts";
import { observeInputRead, observeToolBackgrounded } from "./acp-turn-steer.service.ts";
import {
  chatQuestionReadOf,
  isChatQuestionStep,
  plannerUpdatesOf,
  toolResultUpdateOf,
} from "./acp-wakeup.policy.ts";
import {
  armAcpIdleTimer,
  clearAcpIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  createWakeupState,
  isDuplicateRecentPlanner,
  openSelfTurn,
  recordRecentTurnDedup,
  registerBackgroundTask,
  resumeWatcher,
  settleOpenAcpTool,
  trackAcpUpdateState,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";
import { isStaleStepIndex, watchConversation } from "./acp-wakeup-watching.service.ts";

/* Coordinates reactive between-turn wakeups and transcript reconciliation for `seatd-pipe --acp`. */

const SELF_TURN_TRIGGERS = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call"]);
const SYNTHETIC_DONE_STEP: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }> = {
  kind: "tool_result",
  status: "DONE",
  content: "",
  backgroundTaskId: undefined,
  backgroundDescription: undefined,
};

function handleAcpTranscriptStep(state: WakeupState, step: WakeupTranscriptStep): void {
  const { live } = state.session;
  if (live === undefined) {
    return;
  }
  if (step.kind === "tool_result") {
    if (step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
      registerBackgroundTask(live, step);
      const backgrounded = backgroundedToolOf(state.openAcpTools, step.backgroundDescription);
      if (backgrounded !== undefined) {
        settleOpenAcpTool(state, live, backgrounded, step);
        armAcpIdleTimer(state);
      }
    }
    return;
  }
  if (step.kind !== "planner" || isDuplicateRecentPlanner(state, step)) {
    return;
  }
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  if (step.toolCalls.length > 0) {
    return;
  }
  for (const toolCallId of [...state.openAcpTools.keys()]) {
    settleOpenAcpTool(state, live, toolCallId, SYNTHETIC_DONE_STEP);
  }
  if (!state.hasAcpTextOutput && step.content.trim().length > 0) {
    live.drawer.onUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: step.content },
    });
    state.acpStepText = step.content;
    state.hasAcpTextOutput = true;
  }
  closeSelfTurn(state, "end_turn");
}

function handleTranscriptPlanner(
  state: WakeupState,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  // While agy holds or cancels a prompt it streams over ACP; the transcript step would draw it twice.
  if (isPromptHeld(state.session) || state.session.steer.cancellingPrompt !== undefined) {
    return;
  }
  const isEmpty =
    step.toolCalls.length === 0 && step.content.trim().length === 0 && step.thinking.trim().length === 0;
  if (isEmpty || isDuplicateRecentPlanner(state, step)) {
    return;
  }
  const live = openSelfTurn(state, "transcript");
  if (live === undefined) {
    return;
  }
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  const projected = plannerUpdatesOf(step, () => `wakeup_${state.session.deps.uuid()}`);
  state.pendingTranscriptTools.push(...projected.toolCallIds);
  for (const update of projected.updates) {
    live.drawer.onUpdate(update);
  }
  if (step.toolCalls.length === 0) {
    closeSelfTurn(state, "end_turn");
  }
}

function handleTranscriptToolResult(
  state: WakeupState,
  step: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>,
): void {
  const { live } = state.session;
  if (live === undefined || state.selfTurnSource !== "transcript") {
    return;
  }
  const toolCallId = state.pendingTranscriptTools.shift();
  if (toolCallId !== undefined) {
    live.drawer.onUpdate(toolResultUpdateOf(toolCallId, step));
  }
  registerBackgroundTask(live, step);
}

function handleWakeupMessage(
  state: WakeupState,
  step: Extract<WakeupTranscriptStep, { readonly kind: "wakeup_message" }>,
): void {
  if (!(state.session.isTurnRunning || state.isResumingTurn)) {
    state.recentTurnDedup = undefined;
  }
  const targetId = step.taskId ?? step.sender;
  if (targetId === undefined) {
    return;
  }
  if (step.status === "running") {
    state.session.live?.drawer.progressExternalTask(targetId, step.summary);
    return;
  }
  state.session.live?.drawer.completeExternalTask(targetId, { status: step.status, summary: step.summary });
}

function handleUserTurnStep(
  state: WakeupState,
  step: WakeupTranscriptStep,
  readPrompt: string | undefined,
): void {
  const { live, isTurnRunning } = state.session;
  if (readPrompt !== undefined) {
    clearReplySettleTimer(state);
    observeInputRead(state.session, readPrompt);
  } else if (step.kind === "user_input" || isChatQuestionStep(step)) {
    clearReplySettleTimer(state);
    observeInputRead(state.session, undefined);
  }
  if (step.kind === "tool_result" && live !== undefined) {
    registerBackgroundTask(live, step);
    if (isTurnRunning && step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
      observeToolBackgrounded(state.session, step);
    }
  } else if (isTurnRunning && step.kind === "planner") {
    flushUserTurnPlannerStep(state, step);
  }
}

function handleTranscriptStep(state: WakeupState, step: WakeupTranscriptStep): void {
  if (state.session.isClosed || isStaleStepIndex(state, step.stepIndex)) {
    return;
  }
  let readPrompt: string | undefined;
  if (step.kind === "user_input") {
    // Whatever the bridge is doing when it sees it, the step says `agy` now holds one of the prompts it was given.
    readPrompt = observePromptRead(state.session, step);
  } else if (step.kind === "tool_result") {
    const chatRead = chatQuestionReadOf(step);
    if (chatRead !== undefined) {
      readPrompt = observePromptRead(state.session, chatRead);
    }
  }
  if (readPrompt !== undefined) {
    withdrawReadSteer(state.session, readPrompt);
  }
  if (step.kind === "wakeup_message") {
    clearReplySettleTimer(state);
    handleWakeupMessage(state, step);
    return;
  }
  if (step.kind === "checkpoint") {
    forgetContextSize(state.session);
    state.session.live?.drawer.compact(step);
    return;
  }
  if (state.session.isTurnRunning || state.isResumingTurn) {
    handleUserTurnStep(state, step, readPrompt);
    return;
  }
  if (state.selfTurnSource === "acp") {
    handleAcpTranscriptStep(state, step);
    return;
  }
  if (step.kind === "user_input") {
    state.recentTurnDedup = undefined;
  } else if (step.kind === "planner") {
    handleTranscriptPlanner(state, step);
  } else {
    handleTranscriptToolResult(state, step);
  }
}

function handleUnsolicitedAcpUpdate(state: WakeupState, update: JsonRecord): void {
  const { live, isClosed, steer } = state.session;
  const isBlocked = live === undefined || isClosed || steer.cancellingPrompt !== undefined;
  if (isBlocked || isLateReplyRepeat(state, update)) {
    return;
  }
  const kind = stringField(update, "sessionUpdate") ?? "";
  if (kind === "tool_call_update" && state.selfTurnSource !== "acp") {
    live.drawer.onUpdateOutsideTurn(update);
    return;
  }
  if (!SELF_TURN_TRIGGERS.has(kind) && state.selfTurnSource !== "acp") {
    return;
  }
  if (state.selfTurnSource === "transcript") {
    closeSelfTurn(state, "end_turn", { shouldKick: false });
  }
  if (openSelfTurn(state, "acp") === undefined) {
    return;
  }
  trackAcpUpdateState(state, kind, update);
  live.drawer.onUpdate(update);
  armAcpIdleTimer(state);
}

function createWakeupCoordinator(session: AcpSessionState): WakeupCoordinator {
  const state = createWakeupState(session);
  return {
    attachLive: (live: LiveSession): void =>
      watchConversation(state, live, (step: WakeupTranscriptStep): void => handleTranscriptStep(state, step)),
    beforeUserTurn: (): void => {
      clearReplySettleTimer(state);
      state.userTurnText = "";
      state.hasUserTurnTextOutput = false;
      state.recentTurnDedup = undefined;
      state.lateReplyTail = "";
      closeSelfTurn(state, "end_turn", { shouldKick: false });
    },
    isSelfTurnActive: (): boolean => state.selfTurnSource !== "none",
    onTurnReadyToEnd: (): void => finishPendingReplyIfReady(state, false),
    onHostMessageWaiting: (): void => handleHostMessageWaiting(state),
    onTurnAcpUpdate: (update: JsonRecord): void => onUserTurnAcpUpdate(state, update),
    beforeTurnEnd: async (): Promise<void> => {
      clearReplySettleTimer(state);
      state.isResumingTurn = true;
      try {
        await state.watcher?.pollNow?.();
      } finally {
        state.isResumingTurn = false;
      }
    },
    afterUserTurn: async (): Promise<void> => {
      clearReplySettleTimer(state);
      recordRecentTurnDedup(state, state.userTurnText);
      state.userTurnText = "";
      state.hasUserTurnTextOutput = false;
      if (!session.isClosed && state.selfTurnSource === "none") {
        await resumeWatcher(state);
      }
    },
    onUnsolicitedAcpUpdate: (update: JsonRecord): void => handleUnsolicitedAcpUpdate(state, update),
    reconcileNow: (): Promise<void> => state.watcher?.pollNow?.() ?? Promise.resolve(),
    onInterrupt: (): void => {
      clearReplySettleTimer(state);
      state.recentTurnDedup = undefined;
      closeSelfTurn(state, "cancelled");
    },
    close: (): void => {
      clearReplySettleTimer(state);
      clearAcpIdleTimer(state);
      closeSelfTurn(state, "end_turn");
      state.watcher?.stop();
      state.watcher = undefined;
    },
  };
}

export { createWakeupCoordinator };
