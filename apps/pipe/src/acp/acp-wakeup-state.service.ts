import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { openToolOf } from "./acp-open-tools.policy.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { OpenTool } from "./acp-turn-steer.types.ts";
import { toolResultUpdateOf } from "./acp-wakeup.policy.ts";

/*
 * State and lifecycle helpers for `acp-wakeup.service.ts`: manages self-turn open/close transitions,
 * thinking-aware ACP idle timeouts, recent-turn deduplication, background task registration, and settling
 * open ACP tools when `agy` backgrounds a command without emitting a terminal `tool_call_update`.
 */

const DEFAULT_UNSOLICITED_IDLE_MS = 4000;
const DEFAULT_UNSOLICITED_THINKING_IDLE_MS = 90_000;
const THINKING_IDLE_MULTIPLIER = 8;
const RECENT_TURN_DEDUP_MS = 5000;

interface WakeupState {
  readonly session: AcpSessionState;
  watcher: WakeupWatcher | undefined;
  isResumingTurn: boolean;
  selfTurnSource: "none" | "transcript" | "acp";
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
  acpIdleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Grace timer after a no-tool-call reply step with no tracked drawer task, in case `agy` still holds the prompt. */
  replySettleTimer: ReturnType<typeof setTimeout> | undefined;
  pendingReplyContent: string | undefined;
  pendingReplyDrawn: string;
  /** The end of a reply drawn from `agy`'s transcript, which ACP may still repeat after the turn ended. */
  lateReplyTail: string;
  hasReadLateReply: boolean;
}

function clearReplySettleTimer(state: WakeupState): void {
  clearTimeout(state.replySettleTimer);
  state.replySettleTimer = undefined;
  state.pendingReplyContent = undefined;
  state.pendingReplyDrawn = "";
}

function writeSessionState(session: AcpSessionState, live: LiveSession, value: "running" | "idle"): void {
  const uuid = (): string => session.deps.uuid();
  session.deps.writeLine(sessionStateChangedFrame({ sessionId: live.sessionId, uuid }, value));
  void live.sessionRecord
    .write({ isBusy: value === "running", sessionId: live.sessionId })
    .catch((error: unknown): void =>
      session.deps.log(`seatd-pipe: session record write failed: ${describeError(error)}`),
    );
}

function clearAcpIdleTimer(state: WakeupState): void {
  clearTimeout(state.acpIdleTimer);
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
): void {
  if (step.status === "RUNNING" && step.backgroundTaskId !== undefined) {
    live.drawer.registerExternalTask({
      taskId: step.backgroundTaskId,
      taskType: "local_bash",
      description: step.backgroundDescription ?? "Background command",
      isBackgrounded: true,
      command: step.backgroundDescription,
    });
  }
}

function openSelfTurn(state: WakeupState, source: "transcript" | "acp"): LiveSession | undefined {
  const { live } = state.session;
  if (live === undefined || state.session.isClosed) {
    return undefined;
  }
  if (state.selfTurnSource === "none") {
    state.selfTurnSource = source;
    state.selfTurnStartedAt = state.session.deps.now();
    state.acpStepText = "";
    state.hasAcpTextOutput = false;
    writeSessionState(state.session, live, "running");
    live.drawer.beginTurn({ model: state.session.currentModel, isSilent: false });
  }
  return live;
}

async function resumeWatcher(state: WakeupState): Promise<void> {
  state.isResumingTurn = true;
  try {
    await state.watcher?.resumeFromEnd();
  } finally {
    state.isResumingTurn = false;
  }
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
  if (live !== undefined) {
    live.drawer.endTurn({
      stopReason,
      error: undefined,
      durationMs: Math.max(0, state.session.deps.now() - state.selfTurnStartedAt),
      usage: state.session.lastUsage,
      model: state.session.currentModel,
      window: state.session.contextWindowOverride ?? live.roster.contextWindow,
    });
    writeSessionState(state.session, live, "idle");
    void state.session.deps.sessionMap
      ?.write(live.sessionId, { agySessionId: live.acpSessionId, lastSyncedUuid: live.drawer.parentUuid })
      .catch((error: unknown): void =>
        state.session.deps.log(`seatd-pipe: session map write failed: ${describeError(error)}`),
      );
  }
  if (options.shouldKick !== false && !state.session.isClosed) {
    state.session.kickActions();
  }
}

function resolveAcpIdleMs(state: WakeupState): number {
  const configured = state.session.deps.unsolicitedIdleMs;
  if (state.hasAcpTextOutput) {
    return configured ?? DEFAULT_UNSOLICITED_IDLE_MS;
  }
  if (configured !== undefined) {
    return configured * THINKING_IDLE_MULTIPLIER;
  }
  return DEFAULT_UNSOLICITED_THINKING_IDLE_MS;
}

function armAcpIdleTimer(state: WakeupState): void {
  clearAcpIdleTimer(state);
  if (state.selfTurnSource !== "acp" || state.openAcpTools.size > 0) {
    return;
  }
  state.acpIdleTimer = setTimeout(() => {
    state.acpIdleTimer = undefined;
    if (state.selfTurnSource === "acp" && state.openAcpTools.size === 0) {
      closeSelfTurn(state, "end_turn");
    }
  }, resolveAcpIdleMs(state));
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
    acpIdleTimer: undefined,
    replySettleTimer: undefined,
    pendingReplyContent: undefined,
    pendingReplyDrawn: "",
    lateReplyTail: "",
    hasReadLateReply: false,
  };
}

const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "cancelled"]);

/** Follows which `agy` tool calls are open and what text the unsolicited step has said so far. */
function trackAcpUpdateState(state: WakeupState, kind: string, update: JsonRecord): void {
  const toolCallId = stringField(update, "toolCallId");
  const status = stringField(update, "status") ?? "";
  if (kind === "tool_call" && toolCallId !== undefined) {
    state.openAcpTools.set(toolCallId, openToolOf(update));
    state.hasAcpTextOutput = false;
    state.acpStepText = "";
    return;
  }
  if (kind === "tool_call_update" && toolCallId !== undefined && TERMINAL_STATUSES.has(status)) {
    state.openAcpTools.delete(toolCallId);
    state.hasAcpTextOutput = false;
    state.acpStepText = "";
    return;
  }
  if (kind === "agent_message_chunk") {
    const text = stringField(recordField(update, "content"), "text") ?? "";
    if (text.length > 0) {
      state.hasAcpTextOutput = true;
      state.acpStepText += text;
    }
  }
}

/** Closes any active unsolicited self-turn and stops the wakeup watcher and timers when `agy` dies. */
function detachLiveWakeup(state: WakeupState): void {
  clearReplySettleTimer(state);
  clearAcpIdleTimer(state);
  state.recentTurnDedup = undefined;
  state.lateReplyTail = "";
  state.hasReadLateReply = false;
  closeSelfTurn(state, "end_turn", { shouldKick: false });
  state.watcher?.stop();
  state.watcher = undefined;
}

export type { WakeupState };
export {
  armAcpIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  createWakeupState,
  detachLiveWakeup,
  isDuplicateRecentPlanner,
  openSelfTurn,
  recordRecentTurnDedup,
  registerBackgroundTask,
  resumeWatcher,
  settleOpenAcpTool,
  trackAcpUpdateState,
};
