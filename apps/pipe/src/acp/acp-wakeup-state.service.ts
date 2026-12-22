import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher } from "./acp.types.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import type { TurnOutcome } from "./acp-interaction.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { contextUsedOf } from "./acp-session-context.service.ts";
import { writeSessionCursor } from "./acp-session-cursor.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { timerOf } from "./acp-timer.service.ts";
import type { OpenTool } from "./acp-turn-steer.types.ts";
import { toolResultUpdateOf } from "./acp-wakeup.policy.ts";

/*
 * State and lifecycle helpers for `acp-wakeup.service.ts`: manages self-turn open/close transitions,
 * quiet ACP text replies, recent-turn deduplication, background task registration, and settling
 * open ACP tools when `agy` backgrounds a command without emitting a terminal `tool_call_update`.
 */

const DEFAULT_UNSOLICITED_IDLE_MS = 4000;

/** Post-turn ACP work or controls observed while the user turn finalized asynchronously. */
type PostTurnEvent =
  | { readonly kind: "update"; readonly update: JsonRecord }
  | { readonly kind: "held_answered" | "asked" }
  | { readonly kind: "interrupt"; readonly isCancelling: boolean }
  | { readonly kind: "message_waiting"; readonly isWaiting: boolean };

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
  /** A prompt was read after this turn's call began and before its first word. */
  hasReadBeforeOwnText?: boolean;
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
  /** Offsets in `recentTurnDedup` where a subsequent ended turn's text began. */
  recentTurnBoundaries: number[];
  /** True when Stop cancelled a held prompt while an ACP self-turn was open, before its transcript step arrived. */
  hasCancelledSelfTurn: boolean;
  /**
   * The text of the person's turn's reply step while the turn's text is still that reply's (nothing said since), so
   * what lies past it is known at the turn's end; empty once ACP says more or the turn's text was cut at a step.
   */
  turnStepText: string;
  readonly pendingTranscriptTools: string[];
  readonly openAcpTools: Map<string, OpenTool>;
  /** Whether a step of this session's transcript was ever read (none watched, `--agy-reads=off`, a store elsewhere). */
  hasReadTranscript: boolean;
  /** Whether Desktop was told that `agy`'s own work is shown from ACP alone, no transcript step having been read. */
  hasToldUnread: boolean;
  /** Cancels the wait that ends a turn of `agy`'s own when ACP falls quiet, or when `agy` does not try again. */
  acpIdleTimer: (() => void) | undefined;
  /** Cancels the settle wait after `agy`'s reply, at whose end the person's turn ends. */
  replySettleTimer: (() => void) | undefined;
  pendingReplyContent: string | undefined;
  pendingReplyDrawn: string;
  /** True while a pending reply's open message was kept unclosed for the settle wait, so continuation flushes it. */
  isPendingReplyUnflushed: boolean;
  /** Ordered post-turn ACP updates and held-prompt answers buffered while a user turn finalized asynchronously. */
  readonly pendingPostTurnEvents: PostTurnEvent[];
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
  /**
   * The end of a reply the transcript drew because ACP had not streamed it yet when the turn ended: ACP still owes it.
   * Nothing owed survives the beginning of a new turn.
   */
  lateReplyTail: string;
  hasReadLateReply: boolean;
  /** ACP's chunks that may be the start of the owed tail: withheld, drawn in order if the text goes elsewhere. */
  readonly lateReplyWithheld: JsonRecord[];
}

function clearReplySettleTimer(state: WakeupState): void {
  state.replySettleTimer?.();
  state.replySettleTimer = undefined;
  state.pendingReplyContent = undefined;
  state.pendingReplyDrawn = "";
  state.isPendingReplyUnflushed = false;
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

function clearRecentTurnDedup(state: WakeupState): void {
  state.recentTurnDedup = undefined;
  state.recentTurnBoundaries = [];
  state.hasCancelledSelfTurn = false;
}

/** A turn ended having drawn `text`, which the transcript may record after what earlier turns drew. */
function recordRecentTurnDedup(state: WakeupState, text: string): void {
  const previous = state.recentTurnDedup ?? "";
  if (previous.length > 0 && text.length > 0) {
    state.recentTurnBoundaries.push(previous.length);
  }
  const drawn = `${previous}${text}`;
  if (drawn.trim().length === 0) {
    clearRecentTurnDedup(state);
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
    state.hasReadBeforeOwnText = false;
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
    state.session.interaction.openTurn(live.connection, null);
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
    let outcome: TurnOutcome = "interrupted";
    if (stopReason === "end_turn") {
      outcome = "succeeded";
    }
    state.session.interaction.endTurn(live.connection, { opener: null, outcome, stopReason });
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
    writeSessionCursor(state.session, live);
  }
  markSelfTurn(state.session, false);
  if (options.shouldKick !== false && !state.session.isClosed) {
    state.session.kickActions();
  }
}

/** Quiet settles an ACP reply; with no transcript step ever read it settles any turn ACP opened, as nothing else can. */
function armAcpIdleTimer(state: WakeupState): void {
  clearAcpIdleTimer(state);
  // With a transcript read, a thought or a call ends at the next reply or at agy's answer to the prompt it held, not at
  // quiet; without one, any line's quiet ends the turn.
  const isQuietAnEnd = state.hasAcpTextOutput || !state.hasReadTranscript;
  if (!isQuietAnEnd || state.selfTurnSource !== "acp" || state.openAcpTools.size > 0) {
    return;
  }
  const idleMs = state.session.deps.unsolicitedIdleMs ?? DEFAULT_UNSOLICITED_IDLE_MS;
  state.acpIdleTimer = timerOf(state.session.deps).after(idleMs, (): void => {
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
  // What `agy` said while the call ran is in no step yet: a later step records it.
  state.hasAcpTextOutput = false;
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
    recentTurnBoundaries: [],
    hasCancelledSelfTurn: false,
    turnStepText: "",
    pendingTranscriptTools: [],
    openAcpTools: new Map(),
    hasReadTranscript: false,
    hasToldUnread: false,
    acpIdleTimer: undefined,
    replySettleTimer: undefined,
    pendingReplyContent: undefined,
    pendingReplyDrawn: "",
    isPendingReplyUnflushed: false,
    pendingPostTurnEvents: [],
    isReplyDelayed: false,
    isMessageWaiting: false,
    lateReplyTail: "",
    lateReplyWithheld: [],
    hasReadLateReply: false,
  };
}

export type { PostTurnEvent, WakeupState };
export {
  armAcpIdleTimer,
  clearAcpIdleTimer,
  clearRecentTurnDedup,
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  createWakeupState,
  openSelfTurn,
  recordRecentTurnDedup,
  registerBackgroundTask,
  settleOpenAcpTool,
};
