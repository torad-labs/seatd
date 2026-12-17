import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { backgroundedToolOf } from "./acp-open-tools.policy.ts";
import { forgetContextSize, noteStepUsage } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import {
  backgroundedCallOf,
  forgetEndedTask,
  observeStepCalls,
  observeToolBackgrounded,
} from "./acp-turn-background.service.ts";
import { awaitRetry, discardSelfTurnAttempt, readRetryNote } from "./acp-turn-discard.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";
import {
  finishPendingReplyIfReady,
  flushUserTurnPlannerStep,
  handleHostMessageWaiting,
  isLateReplyRepeat,
  onUserTurnAcpUpdate,
  readSelfTurnPlannerStep,
} from "./acp-turn-reply.service.ts";
import { observeInputRead } from "./acp-turn-steer.service.ts";
import { isChatQuestionStep, plannerUpdatesOf, toolResultUpdateOf } from "./acp-wakeup.policy.ts";
import { noteBackgroundTask, type ToolResultStep } from "./acp-wakeup-background.service.ts";
import type { WakeupMessageStep } from "./acp-wakeup-message.policy.ts";
import { isQuarantinedResult, noteReport } from "./acp-wakeup-quarantine.service.ts";
import { beginReportGeneration, createTaskReports, type TaskReports } from "./acp-wakeup-reports.service.ts";
import {
  armAcpIdleTimer,
  clearAcpIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  createWakeupState,
  isDuplicateRecentPlanner,
  openSelfTurn,
  recordRecentTurnDedup,
  settleOpenAcpTool,
  trackAcpUpdateState,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";
import {
  detachLiveWakeup,
  isStaleStepIndex,
  observeStepRead,
  resumeWatcher,
  watchConversation,
} from "./acp-wakeup-watching.service.ts";

/* Coordinates reactive between-turn wakeups and transcript reconciliation for `seatd-pipe --acp`. */

const SELF_TURN_TRIGGERS = new Set(["agent_message_chunk", "agent_thought_chunk", "tool_call"]);

function handleAcpTranscriptStep(state: WakeupState, reports: TaskReports, step: WakeupTranscriptStep): void {
  const { live } = state.session;
  if (live === undefined) {
    return;
  }
  if (step.kind === "tool_result") {
    if (step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
      // The call the task is known to be of settles, and no other; with none known, the one open command.
      const backgrounded = backgroundedToolOf(
        state.openAcpTools,
        step.backgroundDescription,
        live.drawer.callOfTask(step.backgroundTaskId),
      );
      noteBackgroundTask(reports, live, { step, origin: backgrounded });
      if (backgrounded !== undefined) {
        settleOpenAcpTool(state, live, backgrounded, step);
        armAcpIdleTimer(state);
      }
    }
    return;
  }
  if (step.kind === "planner" && !isDuplicateRecentPlanner(state, step)) {
    readSelfTurnPlannerStep(state, live, step);
  }
}

function handleTranscriptPlanner(
  state: WakeupState,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  // While agy holds or cancels a prompt it streams over ACP; the transcript step would draw it twice.
  if (isPromptHeld(state.session) || state.session.steer.cancellingPrompt !== undefined) {
    return;
  }
  if (step.isDiscarded === true) {
    discardSelfTurnAttempt(state);
    return;
  }
  if (isDuplicateRecentPlanner(state, step)) {
    return;
  }
  const live = openSelfTurn(state, "transcript");
  if (live === undefined) {
    return;
  }
  // A step that stands ends the wait a thrown-away attempt began.
  clearAcpIdleTimer(state);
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

function handleTranscriptToolResult(state: WakeupState, reports: TaskReports, step: ToolResultStep): void {
  const { live } = state.session;
  if (live === undefined || state.selfTurnSource !== "transcript") {
    return;
  }
  const toolCallId = state.pendingTranscriptTools.shift();
  // The paired card still holds its task until `onUpdate` ends it, which is what the background task inherits.
  noteBackgroundTask(reports, live, { step, origin: toolCallId });
  if (toolCallId !== undefined) {
    live.drawer.onUpdate(toolResultUpdateOf(toolCallId, step));
  }
}

/**
 * The message that wakes `agy`: a task of its reported, or a schedule fired. Read outside the person's turn, it
 * begins a turn of `agy`'s own, which works from this step on, though `agy` may say nothing for seconds yet. `agy`
 * does not always answer, so the turn ends if it stays silent as long as it is given to try again. Whose the message
 * is is decided first: one set aside (`acp-wakeup-quarantine.service.ts`) is no word of this connection's work. It
 * begins no turn and holds back no reply. What `agy` then says of its own accord begins a turn as it always does.
 */
function handleWakeupMessage(state: WakeupState, reports: TaskReports, step: WakeupMessageStep): void {
  if (noteReport(state.session, reports, step) === "quarantined") {
    return;
  }
  if (step.taskId !== undefined && step.status !== "running") {
    forgetEndedTask(state.session, step.taskId);
  }
  clearReplySettleTimer(state);
  const isAtRest = !(state.session.isTurnRunning || state.isResumingTurn);
  if (isAtRest) {
    state.recentTurnDedup = undefined;
  }
  const isWaking = state.selfTurnSource === "none" || state.selfTurnSource === "wakeup";
  // While `agy` cancels a prompt nothing it says is drawn, so a turn opened then could only wait out its silence.
  const canWake = isAtRest && isWaking && state.session.steer.cancellingPrompt === undefined;
  if (canWake && openSelfTurn(state, "wakeup") !== undefined) {
    awaitRetry(state);
  }
}

function handleUserTurnStep(
  state: WakeupState,
  reports: TaskReports,
  options: { readonly step: WakeupTranscriptStep; readonly readPrompt: string | undefined },
): void {
  const { step, readPrompt } = options;
  const { live, isTurnRunning } = state.session;
  if (readPrompt !== undefined) {
    clearReplySettleTimer(state);
    observeInputRead(state.session, readPrompt);
  } else if (step.kind === "user_input" || isChatQuestionStep(step)) {
    clearReplySettleTimer(state);
    observeInputRead(state.session, undefined);
  }
  if (step.kind === "tool_result" && live !== undefined && !isQuarantinedResult(state.session, step)) {
    let origin: string | undefined;
    if (step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
      origin = backgroundedCallOf(state.session, step);
    }
    noteBackgroundTask(reports, live, { step, origin });
    if (isTurnRunning && step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
      observeToolBackgrounded(state.session, step, origin);
    }
  } else if (isTurnRunning && step.kind === "planner") {
    observeStepCalls(state.session, step);
    flushUserTurnPlannerStep(state, step);
  }
}

/** A step that is no part of a turn's exchange: a task's report, a compaction, or `agy` saying it tries again. */
function readNoteStep(
  state: WakeupState,
  reports: TaskReports,
  step: Extract<WakeupTranscriptStep, { readonly kind: "wakeup_message" | "checkpoint" | "retry_note" }>,
): void {
  if (step.kind === "wakeup_message") {
    handleWakeupMessage(state, reports, step);
  } else if (step.kind === "checkpoint") {
    forgetContextSize(state.session);
    state.session.live?.drawer.compact(step);
  } else {
    readRetryNote(state);
  }
}

function handleTranscriptStep(state: WakeupState, reports: TaskReports, step: WakeupTranscriptStep): void {
  if (state.session.isClosed || isStaleStepIndex(state, step.stepIndex)) {
    return;
  }
  const readPrompt = observeStepRead(state, step);
  if (step.kind === "wakeup_message" || step.kind === "checkpoint" || step.kind === "retry_note") {
    readNoteStep(state, reports, step);
    return;
  }
  if (state.session.isTurnRunning || state.isResumingTurn) {
    handleUserTurnStep(state, reports, { step, readPrompt });
    return;
  }
  if (state.selfTurnSource === "acp") {
    handleAcpTranscriptStep(state, reports, step);
    return;
  }
  if (step.kind === "user_input") {
    state.recentTurnDedup = undefined;
  } else if (step.kind === "planner") {
    handleTranscriptPlanner(state, step);
  } else {
    handleTranscriptToolResult(state, reports, step);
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
    live.drawer.onAcpUpdateOutsideTurn(update);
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
  live.drawer.onUpdate(update, "acp");
  armAcpIdleTimer(state);
}

function createWakeupCoordinator(session: AcpSessionState): WakeupCoordinator {
  const state = createWakeupState(session);
  const reports = createTaskReports();
  return {
    attachLive: (live: LiveSession): void => {
      beginReportGeneration(reports, live.connection.generation);
      watchConversation(state, live, (step: WakeupTranscriptStep): void =>
        handleTranscriptStep(state, reports, step),
      );
    },
    detachLive: (): void => detachLiveWakeup(state),
    beforeUserTurn: (): void => {
      clearReplySettleTimer(state);
      state.isMessageWaiting = false;
      state.userTurnText = "";
      state.hasUserTurnTextOutput = false;
      state.recentTurnDedup = undefined;
      state.lateReplyTail = "";
      closeSelfTurn(state, "end_turn", { shouldKick: false });
    },
    isSelfTurnActive: (): boolean => state.selfTurnSource !== "none",
    onTurnReadyToEnd: (): void => finishPendingReplyIfReady(state),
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
      state.isMessageWaiting = false;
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
    close: (): void => detachLiveWakeup(state),
  };
}

export { createWakeupCoordinator };
