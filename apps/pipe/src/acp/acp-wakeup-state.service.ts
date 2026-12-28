import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher } from "./acp.types.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import type { TurnOutcome } from "./acp-interaction.types.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { PostTurnEvent } from "./acp-post-turn.types.ts";
import { contextUsedOf } from "./acp-session-context.service.ts";
import { writeSessionCursor } from "./acp-session-cursor.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { timerOf } from "./acp-timer.service.ts";
import type { OpenTool } from "./acp-turn-steer.types.ts";
import { toolResultUpdateOf } from "./acp-wakeup.policy.ts";

/*
 * State and lifecycle helpers for `acp-wakeup.service.ts`: manages self-turn open/close transitions, quiet replies,
 * recent-turn deduplication, background task registration, and settling open tools when `agy` backgrounds a command
 * without emitting a terminal `tool_call_update`.
 */

const DEFAULT_UNSOLICITED_IDLE_MS = 4000;

interface WakeupState {
  readonly session: AcpSessionState;
  watcher: WakeupWatcher | undefined;
  isResumingTurn: boolean;
  isFinalizingWithReply: boolean;
  /**
   * The turn `agy` began on its own: drawn from what the driver tells, or with nothing drawn yet while `agy` has only
   * been woken, though the session works from the wake.
   */
  selfTurnSource: "none" | "wakeup" | "driver";
  /**
   * The reply the transcript recorded that the driver has not told whole yet: that turn of `agy`'s own ends once it
   * has.
   */
  awaitedReply: string | undefined;
  selfTurnStartedAt: number;
  userTurnText: string;
  hasUserTurnTextOutput: boolean;
  /** `agy` has said words in the person's turn since its last call and any attempt it threw away. */
  hasSaidReply: boolean;
  ownStepText: string;
  /**
   * All the driver told in the turn `agy` began on its own, across its steps, and what its recorded reply began with.
   */
  ownTurnText: string;
  /** A prompt was read after this turn's call began and before its first word. */
  hasReadBeforeOwnText?: boolean;
  hasOwnText: boolean;
  lastSeenStepIndex: number | undefined;
  /** The `agy` conversation whose transcript `lastSeenStepIndex` counts in. */
  watchedConversation: string | undefined;
  /**
   * What turns that ended drew that no step read since has recorded, in the order they drew it: a planner step read
   * with no turn open that records its start is passed over, and one that records none of it ends the wait. A step
   * ends the wait, not a clock: the transcript may lag by any time.
   */
  recentTurnDedup: string | undefined;
  /**
   * The text of the person's turn's reply step while the turn's text is still that reply's (nothing said since), so
   * what lies past it is known at the turn's end; empty once the driver says more or the turn's text was cut at a
   * step.
   */
  turnStepText: string;
  readonly openOwnTools: Map<string, OpenTool>;
  /** Whether a step of this session's transcript was ever read (none watched, a store elsewhere). */
  hasReadTranscript: boolean;
  /**
   * Whether Desktop was told that `agy`'s own work is shown only from its pipe, no transcript step having been read.
   */
  hasToldUnread: boolean;
  /** Cancels the wait that ends a turn of `agy`'s own when the driver falls quiet, or when `agy` does not try again. */
  idleTimer: (() => void) | undefined;
  /** Cancels the settle wait after `agy`'s reply, at whose end the person's turn ends. */
  replySettleTimer: (() => void) | undefined;
  /** No pending reply when undefined. A null preview leaves all text to the driver. */
  pendingReplyContent: string | null | undefined;
  pendingReplyDrawn: string;
  pendingReplyStepIndex: number | undefined;
  /** True while a pending reply's open message was kept unclosed for the settle wait, so continuation flushes it. */
  isPendingReplyUnflushed: boolean;
  /** Ordered post-turn driver updates and held-prompt answers buffered while a user turn finalized asynchronously. */
  readonly pendingPostTurnEvents: PostTurnEvent[];
  /** Driver activity after the pending reply has already put off its end once, by the settle wait. */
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
   * The end of a reply the transcript drew because the driver had not streamed it yet when the turn ended: the driver
   * still owes it. Nothing owed survives the beginning of a new turn.
   */
  lateReplyTail: string;
  hasReadLateReply: boolean;
  /**
   * The driver's chunks that may be the start of the owed tail: withheld, drawn in order if the text goes elsewhere.
   */
  readonly lateReplyWithheld: JsonRecord[];
}

function clearReplySettleTimer(state: WakeupState): void {
  state.replySettleTimer?.();
  state.replySettleTimer = undefined;
  state.pendingReplyContent = undefined;
  state.pendingReplyDrawn = "";
  state.pendingReplyStepIndex = undefined;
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

function clearIdleTimer(state: WakeupState): void {
  state.idleTimer?.();
  state.idleTimer = undefined;
}

function clearRecentTurnDedup(state: WakeupState): void {
  state.recentTurnDedup = undefined;
}

/** A turn ended having drawn `text`, which the transcript may record after what earlier turns drew. */
function recordRecentTurnDedup(state: WakeupState, text: string): void {
  const previous = state.recentTurnDedup ?? "";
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

function openSelfTurn(state: WakeupState, source: "wakeup" | "driver"): LiveSession | undefined {
  const { live } = state.session;
  if (live === undefined || state.session.isClosed) {
    return undefined;
  }
  if (state.selfTurnSource === "none") {
    state.selfTurnSource = source;
    state.selfTurnStartedAt = state.session.deps.now();
    state.ownStepText = "";
    state.ownTurnText = "";
    state.hasReadBeforeOwnText = false;
    state.hasOwnText = false;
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
  clearIdleTimer(state);
  const previousSource = state.selfTurnSource;
  const ownText = state.ownStepText;
  const { live } = state.session;
  state.awaitedReply = undefined;
  if (previousSource === "none") {
    return;
  }
  state.selfTurnSource = "none";
  state.ownStepText = "";
  state.hasOwnText = false;
  state.openOwnTools.clear();
  if (previousSource === "driver") {
    recordRecentTurnDedup(state, ownText);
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
      window: live.roster.contextWindow,
    });
    tellSessionState(state.session, live);
    writeSessionCursor(state.session, live);
  }
  markSelfTurn(state.session, false);
  if (options.shouldKick !== false && !state.session.isClosed) {
    state.session.kickActions();
  }
}

/**
 * Quiet settles a driver reply; with no transcript step ever read it settles any turn the driver opened, as nothing
 * else can.
 */
function armIdleTimer(state: WakeupState): void {
  clearIdleTimer(state);
  // With a transcript read, a thought or a call ends at the next reply or at agy's answer to the prompt it held, not at
  // quiet; without one, any line's quiet ends the turn.
  const isQuietAnEnd = state.hasOwnText || !state.hasReadTranscript;
  if (!isQuietAnEnd || state.selfTurnSource !== "driver" || state.openOwnTools.size > 0) {
    return;
  }
  const idleMs = state.session.deps.unsolicitedIdleMs ?? DEFAULT_UNSOLICITED_IDLE_MS;
  state.idleTimer = timerOf(state.session.deps).after(idleMs, (): void => {
    state.idleTimer = undefined;
    // A transcript step read since the wait began decides the turn's end instead, unless the quiet follows text.
    const isStillAnEnd = state.hasOwnText || !state.hasReadTranscript;
    if (isStillAnEnd && state.selfTurnSource === "driver" && state.openOwnTools.size === 0) {
      closeSelfTurn(state, "end_turn");
    }
  });
}

function settleOwnTool(
  state: WakeupState,
  live: LiveSession,
  toolCallId: string,
  step: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>,
): void {
  state.openOwnTools.delete(toolCallId);
  live.drawer.onUpdate(toolResultUpdateOf(toolCallId, step));
  // What `agy` said while the call ran is in no step yet: a later step records it.
  state.hasOwnText = false;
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
    isFinalizingWithReply: false,
    selfTurnSource: "none",
    selfTurnStartedAt: 0,
    userTurnText: "",
    hasUserTurnTextOutput: false,
    hasSaidReply: false,
    ownStepText: "",
    ownTurnText: "",
    hasOwnText: false,
    lastSeenStepIndex: undefined,
    watchedConversation: undefined,
    recentTurnDedup: undefined,
    turnStepText: "",
    awaitedReply: undefined,
    openOwnTools: new Map(),
    hasReadTranscript: false,
    hasToldUnread: false,
    idleTimer: undefined,
    replySettleTimer: undefined,
    pendingReplyContent: undefined,
    pendingReplyDrawn: "",
    pendingReplyStepIndex: undefined,
    isPendingReplyUnflushed: false,
    pendingPostTurnEvents: [],
    isReplyDelayed: false,
    isMessageWaiting: false,
    lateReplyTail: "",
    lateReplyWithheld: [],
    hasReadLateReply: false,
  };
}

export type { WakeupState };
export {
  armIdleTimer,
  clearIdleTimer,
  clearRecentTurnDedup,
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  createWakeupState,
  openSelfTurn,
  recordRecentTurnDedup,
  registerBackgroundTask,
  settleOwnTool,
};
