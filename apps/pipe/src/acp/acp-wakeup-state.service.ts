import { type PipeTimer, SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { contextUsedOf, noteStepUsage } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { OpenTool } from "./acp-turn-steer.types.ts";
import { toolResultUpdateOf } from "./acp-wakeup.policy.ts";

/*
 * State and lifecycle helpers for `acp-wakeup.service.ts`: manages self-turn open/close transitions,
 * quiet ACP text replies, recent-turn deduplication, background task registration, and settling
 * open ACP tools when `agy` backgrounds a command without emitting a terminal `tool_call_update`.
 */

const DEFAULT_UNSOLICITED_IDLE_MS = 4000;
const RECENT_TURN_DEDUP_MS = 5000;

interface WakeupState {
  readonly session: AcpSessionState;
  watcher: WakeupWatcher | undefined;
  isResumingTurn: boolean;
  /**
   * What drew the turn `agy` began on its own: its transcript, ACP, or nothing yet while it has only been woken (the
   * session works from the wake, and the turn is drawn from whichever of the two `agy` speaks through first).
   */
  selfTurnSource: "none" | "wakeup" | "transcript" | "acp";
  selfTurnStartedAt: number;
  userTurnText: string;
  hasUserTurnTextOutput: boolean;
  acpStepText: string;
  hasAcpTextOutput: boolean;
  lastSeenStepIndex: number | undefined;
  /** The `agy` conversation whose transcript `lastSeenStepIndex` counts in. */
  watchedConversation: string | undefined;
  recentTurnDedup: { readonly text: string; readonly expiresAt: number } | undefined;
  readonly pendingTranscriptTools: string[];
  readonly openAcpTools: Map<string, OpenTool>;
  /** What ACP said while no turn was open, held until the transcript says `agy` is at work (`acp-wakeup-held-acp`). */
  readonly heldAcp: JsonRecord[];
  /** The transcript said `agy` is at work on its own before ACP said anything of it: ACP's next line is drawn. */
  isTranscriptAhead: boolean;
  /** Cancels the wait that ends a turn of `agy`'s own when ACP falls quiet, or when `agy` does not try again. */
  acpIdleTimer: (() => void) | undefined;
  /** Cancels the settle wait after `agy`'s reply, at whose end the person's turn ends. */
  replySettleTimer: (() => void) | undefined;
  pendingReplyContent: string | undefined;
  pendingReplyDrawn: string;
  /** ACP activity after the pending reply has already put off its end once, by the settle wait. */
  isReplyDelayed: boolean;
  /**
   * Desktop holds a person's message on its side until the running turn ends. Desktop's own code (its held steers
   * and queued sends) says waiting true when it starts to hold one, then either writes the message to the translator
   * (its held steers flushed, or its queue drained) or says waiting false when the person takes it back. So the flag
   * clears on waiting false and on the next message Desktop writes; what `agy` reads says nothing of it. It is also
   * forgotten when a turn begins or ends.
   */
  isMessageWaiting: boolean;
  /** The end of a reply drawn from `agy`'s transcript, which ACP may still repeat after the turn ended. */
  lateReplyTail: string;
  hasReadLateReply: boolean;
}

/** The clock the turn's waits run on (`AcpSessionDeps.turnTimer`). */
function turnTimerOf(session: AcpSessionState): PipeTimer {
  return session.deps.turnTimer ?? SYSTEM_TIMER;
}

function clearReplySettleTimer(state: WakeupState): void {
  state.replySettleTimer?.();
  state.replySettleTimer = undefined;
  state.pendingReplyContent = undefined;
  state.pendingReplyDrawn = "";
  state.isReplyDelayed = false;
}

function tellDesktop(session: AcpSessionState, live: LiveSession, value: "running" | "idle"): void {
  const uuid = (): string => session.deps.uuid();
  session.deps.writeLine(sessionStateChangedFrame({ sessionId: live.sessionId, uuid }, value));
}

/** The record learns the self-turn began or ended, whatever else the session has under way. */
function markSelfTurn(session: AcpSessionState, isUnderWay: boolean): void {
  void session.sessionRecord
    .setWorking("wakeup", isUnderWay)
    .catch((error: unknown): void =>
      session.deps.log(`seatd-pipe: session record write failed: ${describeError(error)}`),
    );
}

function clearAcpIdleTimer(state: WakeupState): void {
  state.acpIdleTimer?.();
  state.acpIdleTimer = undefined;
}

function recordRecentTurnDedup(state: WakeupState, text: string): void {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    state.recentTurnDedup = undefined;
    return;
  }
  state.recentTurnDedup = { text: trimmed, expiresAt: state.session.deps.now() + RECENT_TURN_DEDUP_MS };
}

function isDuplicateRecentPlanner(
  state: WakeupState,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): boolean {
  const dedup = state.recentTurnDedup;
  state.recentTurnDedup = undefined;
  if (dedup === undefined || state.session.deps.now() > dedup.expiresAt) {
    return false;
  }
  if (step.toolCalls.length === 0 && step.content.trim() === dedup.text) {
    if (step.usage !== undefined) {
      noteStepUsage(state.session, step.usage);
    }
    return true;
  }
  return false;
}

function registerBackgroundTask(
  live: LiveSession,
  step: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>,
  originToolUseId?: string,
): void {
  if (step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
    live.drawer.registerExternalTask({
      taskId: step.backgroundTaskId,
      taskType: "local_bash",
      description: step.backgroundDescription ?? "Background command",
      isBackgrounded: true,
      command: step.backgroundDescription,
      ...(originToolUseId !== undefined && { originToolUseId }),
    });
  }
}

function openSelfTurn(state: WakeupState, source: "wakeup" | "transcript" | "acp"): LiveSession | undefined {
  const { live } = state.session;
  if (live === undefined || state.session.isClosed) {
    return undefined;
  }
  if (state.selfTurnSource === "none") {
    state.selfTurnSource = source;
    state.selfTurnStartedAt = state.session.deps.now();
    state.acpStepText = "";
    state.hasAcpTextOutput = false;
    // A card `agy` asked before its transcript said it is at work still waits for the person, and says so.
    if (state.session.pendingPermissions.size === 0) {
      tellDesktop(state.session, live, "running");
    }
    markSelfTurn(state.session, true);
  } else if (state.selfTurnSource !== "wakeup" || source === "wakeup") {
    return live;
  }
  if (source !== "wakeup") {
    // The woken turn is drawn from what `agy` says first.
    state.selfTurnSource = source;
    live.drawer.beginTurn({ model: state.session.currentModel, isSilent: false });
  }
  return live;
}

function closeSelfTurn(
  state: WakeupState,
  stopReason: string,
  options: { readonly shouldKick?: boolean } = {},
): void {
  clearAcpIdleTimer(state);
  const previousSource = state.selfTurnSource;
  const acpText = state.acpStepText;
  const { live } = state.session;
  if (previousSource === "none") {
    return;
  }
  state.selfTurnSource = "none";
  state.acpStepText = "";
  state.hasAcpTextOutput = false;
  state.pendingTranscriptTools.length = 0;
  state.openAcpTools.clear();
  if (previousSource === "acp") {
    recordRecentTurnDedup(state, acpText);
  }
  if (live !== undefined && previousSource === "wakeup") {
    // `agy` was woken and said nothing: no turn was drawn, so none is ended, and the session rests.
    tellDesktop(state.session, live, "idle");
  } else if (live !== undefined) {
    live.drawer.endTurn({
      userMessageUuid: null,
      stopReason,
      error: undefined,
      durationMs: Math.max(0, state.session.deps.now() - state.selfTurnStartedAt),
      usage: state.session.lastUsage,
      contextTokens: contextUsedOf(state.session),
      model: state.session.currentModel,
      window: state.session.contextWindowOverride ?? live.roster.contextWindow,
    });
    tellDesktop(state.session, live, "idle");
    void state.session.deps.sessionMap
      ?.write(live.sessionId, { agySessionId: live.acpSessionId, lastSyncedUuid: live.drawer.parentUuid })
      .catch((error: unknown): void =>
        state.session.deps.log(`seatd-pipe: session map write failed: ${describeError(error)}`),
      );
  }
  markSelfTurn(state.session, false);
  if (options.shouldKick !== false && !state.session.isClosed) {
    state.session.kickActions();
  }
}

/** Quiet can settle an ACP reply, but cannot tell us that thinking or tool work is finished. */
function armAcpIdleTimer(state: WakeupState): void {
  clearAcpIdleTimer(state);
  if (!state.hasAcpTextOutput || state.selfTurnSource !== "acp" || state.openAcpTools.size > 0) {
    return;
  }
  const idleMs = state.session.deps.unsolicitedIdleMs ?? DEFAULT_UNSOLICITED_IDLE_MS;
  state.acpIdleTimer = turnTimerOf(state.session).after(idleMs, (): void => {
    state.acpIdleTimer = undefined;
    if (state.selfTurnSource === "acp" && state.openAcpTools.size === 0) {
      closeSelfTurn(state, "end_turn");
    }
  });
}

function settleOpenAcpTool(
  state: WakeupState,
  live: LiveSession,
  toolCallId: string,
  step: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>,
): void {
  state.openAcpTools.delete(toolCallId);
  live.drawer.onUpdate(toolResultUpdateOf(toolCallId, step));
  state.hasAcpTextOutput = false;
  state.acpStepText = "";
}

function continuedTurnText(state: WakeupState): string {
  if (state.hasUserTurnTextOutput) {
    return state.userTurnText;
  }
  return "";
}

function createWakeupState(session: AcpSessionState): WakeupState {
  return {
    session,
    watcher: undefined,
    isResumingTurn: false,
    selfTurnSource: "none",
    selfTurnStartedAt: 0,
    userTurnText: "",
    hasUserTurnTextOutput: false,
    acpStepText: "",
    hasAcpTextOutput: false,
    lastSeenStepIndex: undefined,
    watchedConversation: undefined,
    recentTurnDedup: undefined,
    pendingTranscriptTools: [],
    openAcpTools: new Map(),
    heldAcp: [],
    isTranscriptAhead: false,
    acpIdleTimer: undefined,
    replySettleTimer: undefined,
    pendingReplyContent: undefined,
    pendingReplyDrawn: "",
    isReplyDelayed: false,
    isMessageWaiting: false,
    lateReplyTail: "",
    hasReadLateReply: false,
  };
}

export type { WakeupState };
export {
  armAcpIdleTimer,
  clearAcpIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  createWakeupState,
  isDuplicateRecentPlanner,
  openSelfTurn,
  recordRecentTurnDedup,
  registerBackgroundTask,
  settleOpenAcpTool,
  turnTimerOf,
};
