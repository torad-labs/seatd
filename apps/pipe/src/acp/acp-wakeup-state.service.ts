import { type PipeTimer, SYSTEM_TIMER } from "../pipe/pipe-timer.service.ts";
import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher } from "./acp.types.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { contextUsedOf } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { ActivePrompt, OpenTool } from "./acp-turn-steer.types.ts";
import { toolResultUpdateOf } from "./acp-wakeup.policy.ts";

/*
 * State and lifecycle helpers for `acp-wakeup.service.ts`: manages self-turn open/close transitions,
 * quiet ACP text replies, recent-turn deduplication, background task registration, and settling
 * open ACP tools when `agy` backgrounds a command without emitting a terminal `tool_call_update`.
 */

const DEFAULT_UNSOLICITED_IDLE_MS = 4000;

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
  /** Every text ACP drew in the turn `agy` began on its own, across its steps. */
  acpTurnText: string;
  hasAcpTextOutput: boolean;
  lastSeenStepIndex: number | undefined;
  /** The `agy` conversation whose transcript `lastSeenStepIndex` counts in. */
  watchedConversation: string | undefined;
  /**
   * What turns that ended drew that no step read since has recorded, in the order they drew it: a planner step read
   * with no turn open that records its start is passed over, and one that records none of it ends the wait. A step
   * ends the wait, not a clock: the transcript may lag by any time.
   */
  recentTurnDedup: string | undefined;
  /** The text of the last step of the person's turn the transcript recorded; what ACP said past it is yet to be. */
  turnStepText: string;
  readonly pendingTranscriptTools: string[];
  readonly openAcpTools: Map<string, OpenTool>;
  /** What ACP said while no turn was open, held until the transcript says `agy` is at work (`acp-wakeup-held-acp`). */
  readonly heldAcp: JsonRecord[];
  /** The transcript said `agy` is at work on its own before ACP said anything of it: ACP's next line is drawn. */
  isTranscriptAhead: boolean;
  /**
   * Whether a step of this session's transcript was ever read. Until one is, the transcript cannot say where `agy`'s
   * own work begins or ends (none watched, `--agy-reads=off`, a store not where it is looked for), so ACP opens and ends
   * that work's turns, as it did before the transcript decided them; once one is, only the transcript does.
   */
  hasReadTranscript: boolean;
  /** Whether Desktop was told that `agy`'s own work is shown from ACP alone, no transcript step having been read. */
  hasToldUnread: boolean;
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
  /** The whole of what was awaited: ACP may send its copy more than once, and each is a repeat. */
  lateReplyWhole: string;
  hasReadLateReply: boolean;
  /** The transcript drew that reply's thinking too, so ACP's late copy of the thought is a repeat; else it is new. */
  isLateThoughtRepeat: boolean;
  /**
   * The person's prompt whose reply's copy is awaited; none for a reply of `agy`'s own turn. ACP sends a prompt's lines
   * before its answer, so in a later person's turn, once `agy` answered that prompt, text is that turn's own.
   */
  lateReplyPrompt: ActivePrompt | undefined;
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

/** A turn ended having drawn `text`, which the transcript may record after what earlier turns drew. */
function recordRecentTurnDedup(state: WakeupState, text: string): void {
  const drawn = `${state.recentTurnDedup ?? ""}${text}`;
  if (drawn.trim().length === 0) {
    state.recentTurnDedup = undefined;
    return;
  }
  state.recentTurnDedup = drawn;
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
    state.acpTurnText = "";
    state.hasAcpTextOutput = false;
    // A card `agy` asked before its transcript said it is at work still waits for the person, and says so.
    tellSessionState(state.session, live);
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
    tellSessionState(state.session, live);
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
    tellSessionState(state.session, live);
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

/** Quiet settles an ACP reply; with no transcript step ever read it settles any turn ACP opened, as nothing else can. */
function armAcpIdleTimer(state: WakeupState): void {
  clearAcpIdleTimer(state);
  // With a transcript read, a thought or a call is not the end of anything; without one, any line's quiet ends the turn.
  const isQuietAnEnd = state.hasAcpTextOutput || !state.hasReadTranscript;
  if (!isQuietAnEnd || state.selfTurnSource !== "acp" || state.openAcpTools.size > 0) {
    return;
  }
  const idleMs = state.session.deps.unsolicitedIdleMs ?? DEFAULT_UNSOLICITED_IDLE_MS;
  state.acpIdleTimer = turnTimerOf(state.session).after(idleMs, (): void => {
    state.acpIdleTimer = undefined;
    // A transcript step read since the wait began decides the turn's end instead, unless the quiet follows text.
    const isStillAnEnd = state.hasAcpTextOutput || !state.hasReadTranscript;
    if (isStillAnEnd && state.selfTurnSource === "acp" && state.openAcpTools.size === 0) {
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
    acpTurnText: "",
    hasAcpTextOutput: false,
    lastSeenStepIndex: undefined,
    watchedConversation: undefined,
    recentTurnDedup: undefined,
    turnStepText: "",
    pendingTranscriptTools: [],
    openAcpTools: new Map(),
    heldAcp: [],
    isTranscriptAhead: false,
    hasReadTranscript: false,
    hasToldUnread: false,
    acpIdleTimer: undefined,
    replySettleTimer: undefined,
    pendingReplyContent: undefined,
    pendingReplyDrawn: "",
    isReplyDelayed: false,
    isMessageWaiting: false,
    lateReplyTail: "",
    lateReplyWhole: "",
    isLateThoughtRepeat: false,
    lateReplyPrompt: undefined,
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
  openSelfTurn,
  recordRecentTurnDedup,
  registerBackgroundTask,
  settleOpenAcpTool,
  turnTimerOf,
};
