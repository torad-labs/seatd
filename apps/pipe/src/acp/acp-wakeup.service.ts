import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { notificationFrame } from "./acp-notifications.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { forgetContextSize } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WakeupCoordinator } from "./acp-session-state.types.ts";
import {
  backgroundedCallOf,
  observeStepCalls,
  observeToolBackgrounded,
} from "./acp-turn-background.service.ts";
import { awaitRetry, readRetryNote } from "./acp-turn-discard.service.ts";
import { textPastStep } from "./acp-turn-reply.policy.ts";
import {
  finishPendingReplyIfReady,
  flushUserTurnPlannerStep,
  handleHostMessage,
  handleHostMessageWaiting,
  isLateReplyRepeat,
  onUserTurnAcpUpdate,
} from "./acp-turn-reply.service.ts";
import { observeInputRead } from "./acp-turn-steer.service.ts";
import { isChatQuestionStep } from "./acp-wakeup.policy.ts";
import { noteBackgroundTask } from "./acp-wakeup-background.service.ts";
import { awaitReplyCopy } from "./acp-wakeup-copies.service.ts";
import {
  drawAcpLine,
  drawHeldAcp,
  drawHeldInUserTurn,
  holdAcpLine,
  SELF_TURN_TRIGGERS,
} from "./acp-wakeup-held-acp.service.ts";
import type { WakeupMessageStep } from "./acp-wakeup-message.policy.ts";
import { isQuarantinedResult, noteReport } from "./acp-wakeup-quarantine.service.ts";
import { beginReportGeneration, createTaskReports, type TaskReports } from "./acp-wakeup-reports.service.ts";
import { readSelfTurnStep } from "./acp-wakeup-self-turn.service.ts";
import {
  clearReplySettleTimer,
  closeSelfTurn,
  createWakeupState,
  openSelfTurn,
  recordRecentTurnDedup,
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

/** Told once, when a person's turn ends and no step of `agy`'s transcript has been read in this session. */
const UNREAD_NOTICE =
  "agy's transcript has not been read in this session, so the work agy does on its own is shown from ACP alone: " +
  "its turns end when agy falls quiet.";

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
    // What ACP said before the wake was read is the woken turn's first words.
    drawHeldAcp(state);
  }
  if (isAtRest) {
    state.isTranscriptAhead = false;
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
  state.hasReadTranscript = true;
  const readPrompt = observeStepRead(state, step);
  if (step.kind === "wakeup_message" || step.kind === "checkpoint" || step.kind === "retry_note") {
    readNoteStep(state, reports, step);
    return;
  }
  if (state.session.isTurnRunning || state.isResumingTurn) {
    handleUserTurnStep(state, reports, { step, readPrompt });
    return;
  }
  readSelfTurnStep(state, reports, step);
}

function handleUnsolicitedAcpUpdate(state: WakeupState, update: JsonRecord): void {
  const { live, isClosed, steer } = state.session;
  const isBlocked = live === undefined || isClosed || steer.cancellingPrompt !== undefined;
  if (isBlocked || isLateReplyRepeat(state, update)) {
    return;
  }
  const kind = stringField(update, "sessionUpdate") ?? "";
  // With no turn open, only a transcript that has been read can say `agy` is at work (`acp-wakeup-held-acp`); with
  // none read, ACP opens the turn and its quiet ends it.
  if (state.selfTurnSource === "none" && state.hasReadTranscript && holdAcpLine(state, kind, update)) {
    return;
  }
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
  drawAcpLine(state, kind, update);
}

/**
 * Desktop's Stop ends the turn `agy` began on its own. What it said with no turn open stays held for the next, and the
 * transcript's record of what an ended turn drew is still known for what it is.
 */
function stopSelfTurn(state: WakeupState): void {
  clearReplySettleTimer(state);
  state.isTranscriptAhead = false;
  closeSelfTurn(state, "cancelled");
}

/** A person's turn is about to begin: the turn `agy` began on its own ends; what it said with no turn open waits. */
function endSelfTurnForUser(state: WakeupState): void {
  clearReplySettleTimer(state);
  state.isMessageWaiting = false;
  state.userTurnText = "";
  state.hasUserTurnTextOutput = false;
  state.recentTurnDedup = undefined;
  state.isTranscriptAhead = false;
  state.turnStepText = "";
  closeSelfTurn(state, "end_turn", { shouldKick: false });
}

/**
 * ACP may send the reply it streamed in the person's turn again once the turn ended, while `agy` still holds its
 * prompt: that copy is a repeat. What the transcript drew of this reply is already what is awaited.
 */
function expectTurnReplyCopy(state: WakeupState): void {
  const reply = state.userTurnText;
  const { heldPrompt } = state.session.steer;
  const isAwaited = state.lateReplyTail.length > 0 && state.lateReplyPrompt === heldPrompt;
  if (isAwaited || heldPrompt === undefined || reply.trim().length === 0) {
    return;
  }
  awaitReplyCopy(state, reply, { prompt: heldPrompt, isThoughtDrawn: false });
}

/**
 * In a person's turn, ACP's copy of an earlier turn's reply comes before this turn's own text; once the turn drew its
 * text, only the copy of the reply it is settling on is a repeat.
 */
function isCopyAwaitedInTurn(state: WakeupState): boolean {
  const asked = state.lateReplyPrompt;
  const isThisTurns = asked !== undefined && asked === state.session.steer.activePrompt;
  return !state.hasUserTurnTextOutput || (isThisTurns && state.pendingReplyContent !== undefined);
}

/** A person's turn ended, or `agy` was opened: the watcher looks on from the transcript's end. */
async function finishUserTurn(state: WakeupState): Promise<void> {
  clearReplySettleTimer(state);
  state.isMessageWaiting = false;
  // The transcript's record of what ACP said past its last step, or of the reply, is passed over however late.
  const past = textPastStep(state.userTurnText, state.turnStepText);
  if (past.trim().length > 0) {
    recordRecentTurnDedup(state, past);
  } else {
    recordRecentTurnDedup(state, state.userTurnText);
  }
  state.turnStepText = "";
  expectTurnReplyCopy(state);
  state.userTurnText = "";
  state.hasUserTurnTextOutput = false;
  if (!state.session.isClosed && state.selfTurnSource === "none") {
    await resumeWatcher(state);
  }
}

/** A person's turn ended with no step of the transcript read yet: Desktop is told once how `agy`'s own work shows. */
function tellUnreadOnce(state: WakeupState): void {
  const { live, isClosed, deps } = state.session;
  if (state.hasReadTranscript || state.hasToldUnread || live === undefined || isClosed) {
    return;
  }
  state.hasToldUnread = true;
  deps.writeLine(
    notificationFrame(live.sessionId, deps.uuid(), {
      subtype: "informational",
      level: "notice",
      content: UNREAD_NOTICE,
    }),
  );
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
    beforeUserTurn: (): void => endSelfTurnForUser(state),
    onUserTurnBegun: (): void => drawHeldInUserTurn(state),
    onUserTurnEnded: (): void => tellUnreadOnce(state),
    isSelfTurnActive: (): boolean => state.selfTurnSource !== "none",
    onTurnReadyToEnd: (): void => finishPendingReplyIfReady(state),
    onHostMessageWaiting: (isWaiting: boolean): void => handleHostMessageWaiting(state, isWaiting),
    onHostMessage: (line: JsonRecord): void => handleHostMessage(state, line),
    onTurnAcpUpdate: (update: JsonRecord): void => onUserTurnAcpUpdate(state, update),
    isLateRepeat: (update: JsonRecord): boolean =>
      isCopyAwaitedInTurn(state) && isLateReplyRepeat(state, update),
    beforeTurnEnd: async (): Promise<void> => {
      clearReplySettleTimer(state);
      state.isResumingTurn = true;
      try {
        await state.watcher?.pollNow?.();
      } finally {
        state.isResumingTurn = false;
      }
    },
    afterUserTurn: (): Promise<void> => finishUserTurn(state),
    onUnsolicitedAcpUpdate: (update: JsonRecord): void => handleUnsolicitedAcpUpdate(state, update),
    reconcileNow: (): Promise<void> => state.watcher?.pollNow?.() ?? Promise.resolve(),
    onInterrupt: (): void => stopSelfTurn(state),
    beforeClose: (): void => {
      drawHeldAcp(state);
    },
    close: (): void => detachLiveWakeup(state),
  };
}

export { createWakeupCoordinator };
