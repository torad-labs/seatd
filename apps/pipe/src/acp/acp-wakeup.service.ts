import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { notificationFrame } from "./acp-notifications.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { bodyOfRead, cutBodyOfRead } from "./acp-prompt-read-match.policy.ts";
import { isOwnReadStep } from "./acp-read-table.service.ts";
import { forgetContextSize } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WaitingAsk, WakeupCoordinator } from "./acp-session-state.types.ts";
import { noteOwnRead } from "./acp-steer-read.service.ts";
import {
  backgroundedCallOf,
  observeStepCalls,
  observeToolBackgrounded,
} from "./acp-turn-background.service.ts";
import { awaitRetry, readRetryNote } from "./acp-turn-discard.service.ts";
import { textPastStep } from "./acp-turn-reply.policy.ts";
import {
  cancelPendingReply,
  finishPendingReplyIfReady,
  flushUserTurnPlannerStep,
  handleHostMessage,
  handleHostMessageWaiting,
  onUserTurnAcpUpdate,
} from "./acp-turn-reply.service.ts";
import { observeInputRead } from "./acp-turn-steer.service.ts";
import { isChatQuestionStep } from "./acp-wakeup.policy.ts";
import {
  applyStopSelfTurn,
  drainPostTurnEvents,
  drawUnsolicitedLine,
  drawWithheldAtClose,
  endOwedReplyAtAsk,
  releaseOwedReply,
} from "./acp-wakeup-acp-lines.service.ts";
import { noteBackgroundTask } from "./acp-wakeup-background.service.ts";
import { discardLateReply } from "./acp-wakeup-copies.service.ts";
import type { WakeupMessageStep } from "./acp-wakeup-message.policy.ts";
import { isQuarantinedResult, noteReport } from "./acp-wakeup-quarantine.service.ts";
import { beginReportGeneration, createTaskReports, type TaskReports } from "./acp-wakeup-reports.service.ts";
import { readSelfTurnStep } from "./acp-wakeup-self-turn.service.ts";
import {
  clearRecentTurnDedup,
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
  cancelPendingReply(state);
  const isAtRest = !(state.session.isTurnRunning || state.isResumingTurn || state.session.isFinalizingTurn);
  if (isAtRest) {
    clearRecentTurnDedup(state);
  }
  const isWaking = state.selfTurnSource === "none" || state.selfTurnSource === "wakeup";
  // While `agy` cancels a prompt nothing it says is drawn, so a turn opened then could only wait out its silence.
  const canWake = isAtRest && isWaking && state.session.steer.cancellingPrompt === undefined;
  if (canWake && openSelfTurn(state, "wakeup") !== undefined) {
    awaitRetry(state);
    // A turn begins: nothing ACP owed survives it, and what was withheld as its start is the woken turn's first words.
    releaseOwedReply(state);
  }
}

/** What a read holds that names no prompt by its whole text: its text, or the start of it `agy` cut short. */
function unnamedReadOf(step: WakeupTranscriptStep): {
  readonly cut?: string | undefined;
  readonly body?: string | undefined;
} {
  if (step.kind !== "user_input") {
    return {};
  }
  return { cut: cutBodyOfRead(step), body: bodyOfRead(step) };
}

/** A step of a person's turn, or of one being resumed; `isInDesktopTurn` says whether Desktop's turn ran as it came. */
function handleUserTurnStep(
  state: WakeupState,
  reports: TaskReports,
  options: {
    readonly step: WakeupTranscriptStep;
    readonly readPrompt: string | undefined;
    readonly isInDesktopTurn: boolean;
  },
): void {
  const { step, readPrompt, isInDesktopTurn } = options;
  const { live } = state.session;
  if (readPrompt !== undefined) {
    cancelPendingReply(state);
    observeInputRead(state.session, readPrompt);
  } else if (step.kind === "user_input" || isChatQuestionStep(step)) {
    cancelPendingReply(state);
    observeInputRead(state.session, undefined, unnamedReadOf(step));
  }
  if (step.kind === "tool_result" && live !== undefined && !isQuarantinedResult(state.session, step)) {
    let origin: string | undefined;
    if (step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
      origin = backgroundedCallOf(state.session, step);
    }
    noteBackgroundTask(reports, live, { step, origin });
    if (isInDesktopTurn && step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
      observeToolBackgrounded(state.session, step, origin);
    }
  } else if (isInDesktopTurn && step.kind === "planner") {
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
  // Only a read of one of this `agy`'s own prompts says its reads can be seen: a step new by its index may be one the
  // `agy` before it wrote as it went.
  const isOwn =
    step.kind === "user_input" &&
    isOwnReadStep(state.session.steer, step, state.session.permissionMode === "plan");
  if (readPrompt !== undefined || isOwn) {
    noteOwnRead(state.session.steer);
  }
  if (step.kind === "wakeup_message" || step.kind === "checkpoint" || step.kind === "retry_note") {
    readNoteStep(state, reports, step);
    return;
  }
  if (state.session.isTurnRunning || state.isResumingTurn || state.session.isFinalizingTurn) {
    handleUserTurnStep(state, reports, { step, readPrompt, isInDesktopTurn: state.session.isTurnRunning });
    return;
  }
  readSelfTurnStep(state, reports, step);
}

function handleUnsolicitedAcpUpdate(state: WakeupState, update: JsonRecord): void {
  const { live, isClosed, steer, isFinalizingTurn } = state.session;
  const isBlocked = live === undefined || isClosed || steer.cancellingPrompt !== undefined;
  if (isBlocked) {
    return;
  }
  if (isFinalizingTurn) {
    state.pendingPostTurnEvents.push({ kind: "update", update });
    steer.nextOutput?.resolve();
    return;
  }
  drawUnsolicitedLine(state, update);
}

/** Desktop's Stop ends the turn `agy` began on its own, as stopped. The record of what an ended turn drew is kept. */
function stopSelfTurn(state: WakeupState): void {
  clearReplySettleTimer(state);
  const isCancelling = state.session.steer.cancellingPrompt !== undefined;
  if (state.session.isFinalizingTurn) {
    state.pendingPostTurnEvents.push({ kind: "interrupt", isCancelling });
    return;
  }
  state.pendingPostTurnEvents.length = 0;
  applyStopSelfTurn(state, isCancelling);
}

/**
 * A person's turn is about to begin: the turn `agy` began on its own ends, and nothing ACP owed survives it; what was
 * withheld as its start is drawn first, in that turn of `agy`'s own.
 */
function endSelfTurnForUser(state: WakeupState): void {
  clearReplySettleTimer(state);
  state.pendingPostTurnEvents.length = 0;
  releaseOwedReply(state);
  state.isMessageWaiting = false;
  state.userTurnText = "";
  state.hasUserTurnTextOutput = false;
  clearRecentTurnDedup(state);
  state.turnStepText = "";
  closeSelfTurn(state, "end_turn", { shouldKick: false });
}

/**
 * `agy` answered the prompt it held, or the cancel a Stop sent it: ACP sends a prompt's lines before its answer, so
 * what was withheld as the owed end of the reply belonged to the turn the transcript drew, and is discarded, and a
 * turn of `agy`'s own ACP opened since, of that prompt's work, is over. It ends here even when it said only thoughts
 * or calls, which no quiet ends once a step of the transcript was read.
 */
function endHeldPromptWork(state: WakeupState): void {
  if (state.session.isFinalizingTurn) {
    state.pendingPostTurnEvents.push({ kind: "held_answered" });
    return;
  }
  discardLateReply(state);
  if (state.selfTurnSource === "acp") {
    closeSelfTurn(state, "end_turn");
  }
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
    onUserTurnEnded: (options?: { readonly isAnswered?: boolean }): void => {
      tellUnreadOnce(state);
      drainPostTurnEvents(state, options?.isAnswered !== false);
    },
    isSelfTurnActive: (): boolean => state.selfTurnSource !== "none",
    hasSaidReply: (): boolean => !state.isNoticeLast && state.userTurnText.trim().length > 0,
    onTurnReadyToEnd: (): void => finishPendingReplyIfReady(state),
    onHeldPromptAnswered: (): void => endHeldPromptWork(state),
    onHostMessageWaiting: (isWaiting: boolean): void => handleHostMessageWaiting(state, isWaiting),
    onHostMessage: (line: JsonRecord): void => handleHostMessage(state, line),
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
    afterUserTurn: (): Promise<void> => finishUserTurn(state),
    onUnsolicitedAcpUpdate: (update: JsonRecord): void => handleUnsolicitedAcpUpdate(state, update),
    onAgentAsk: (ask?: WaitingAsk): void => endOwedReplyAtAsk(state, ask),
    reconcileNow: (): Promise<void> => state.watcher?.pollNow?.() ?? Promise.resolve(),
    onInterrupt: (): void => stopSelfTurn(state),
    drawWithheld: (): void => drawWithheldAtClose(state),
    close: (): void => detachLiveWakeup(state),
  };
}

export { createWakeupCoordinator, UNREAD_NOTICE };
