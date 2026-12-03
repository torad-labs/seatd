import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import {
  endTurnAtReply,
  endTurnAtSettledReply,
  isReplyReadyToEnd,
  isReplyTheTurnsEnd,
} from "./acp-turn-end.service.ts";
import { lateReplyOf, replyTailOf } from "./acp-turn-reply.policy.ts";
import { steerAtStepEnd } from "./acp-turn-steer.service.ts";
import {
  armAcpIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  DEFAULT_UNSOLICITED_IDLE_MS,
  settleOpenAcpTool,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * The user turn's reply step, read from `agy`'s transcript. A step with no tool calls is `agy`'s reply: its text is
 * flushed to Desktop, a message `agy` refused earlier is steered again, and when background work holds
 * `session/prompt` open the Desktop turn ends there (immediately when tracked in the drawer, or after a short settle
 * grace window when hidden background work or an in-flight ACP tool_call_update holds the prompt).
 */

const DEFAULT_REPLY_SETTLE_MS = 2000;

/** Draws the end of the reply ACP has not streamed yet, and remembers it so ACP's late repeat of it is known. */
function drawReplyTail(state: WakeupState, live: LiveSession, content: string, drawn: string): void {
  const tail = replyTailOf(drawn, content);
  if (tail.length === 0) {
    return;
  }
  live.drawer.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tail } });
  state.userTurnText = drawn + tail;
  state.hasUserTurnTextOutput = true;
  state.lateReplyTail = tail;
  state.hasReadLateReply = false;
}

function persistFlushedTurn(state: WakeupState, live: LiveSession): void {
  if (state.hasUserTurnTextOutput) {
    state.hasUserTurnTextOutput = false;
    void state.session.deps.sessionMap
      ?.write(live.sessionId, {
        agySessionId: live.acpSessionId,
        lastSyncedUuid: live.drawer.parentUuid,
      })
      .catch((error: unknown): void => {
        state.session.deps.log(`seatd-pipe: session map write failed: ${describeError(error)}`);
      });
  }
}

function settlePendingReply(state: WakeupState): void {
  const content = state.pendingReplyContent;
  const drawn = state.pendingReplyDrawn;
  const { live } = state.session;
  if (content === undefined || state.session.isClosed || live === undefined) {
    clearReplySettleTimer(state);
    return;
  }
  if (!isReplyReadyToEnd(state.session)) {
    return;
  }
  clearReplySettleTimer(state);
  drawReplyTail(state, live, content, drawn);
  live.drawer.flushOpenMessage("end_turn");
  persistFlushedTurn(state, live);
  endTurnAtSettledReply(state.session);
}

function scheduleReplySettle(state: WakeupState, _live: LiveSession): void {
  if (state.replySettleTimer !== undefined) {
    clearTimeout(state.replySettleTimer);
  }
  const delayMs = state.session.deps.replySettleMs ?? DEFAULT_REPLY_SETTLE_MS;
  state.replySettleTimer = setTimeout(() => {
    state.replySettleTimer = undefined;
    settlePendingReply(state);
  }, delayMs);
}

/** Ends the Desktop turn immediately if a reply step already arrived and the last foreground tool or read just settled. */
function finishPendingReplyIfReady(state: WakeupState, shouldEndWithoutBackground: boolean): void {
  if (state.pendingReplyContent === undefined) {
    return;
  }
  if (shouldEndWithoutBackground || isReplyTheTurnsEnd(state.session)) {
    settlePendingReply(state);
    return;
  }
  if (
    isReplyReadyToEnd(state.session) &&
    state.replySettleTimer === undefined &&
    state.session.live !== undefined
  ) {
    scheduleReplySettle(state, state.session.live);
  }
}

/** Closes an active unsolicited self-turn or settles a pending reply immediately when Desktop holds a queued message. */
function handleHostMessageWaiting(state: WakeupState): void {
  if (!state.session.isTurnRunning && state.selfTurnSource !== "none") {
    closeSelfTurn(state, "end_turn");
    return;
  }
  finishPendingReplyIfReady(state, true);
}

/** Tracks user-turn ACP updates for reply-tail alignment and cancels or re-arms a pending reply-settle timer. */
function onUserTurnAcpUpdate(state: WakeupState, update: JsonRecord): void {
  const kind = stringField(update, "sessionUpdate");
  if (kind === "agent_message_chunk") {
    const text = stringField(recordField(update, "content"), "text") ?? "";
    if (text.length > 0) {
      state.userTurnText = continuedTurnText(state) + text;
      state.hasUserTurnTextOutput = true;
      if (state.replySettleTimer !== undefined && state.session.live !== undefined) {
        state.pendingReplyDrawn += text;
        scheduleReplySettle(state, state.session.live);
      }
    }
  } else if (kind === "tool_call" || kind === "agent_thought_chunk") {
    clearReplySettleTimer(state);
    if (kind === "tool_call") {
      state.userTurnText = "";
      state.hasUserTurnTextOutput = false;
    }
  }
}

/*
 * `agy` sometimes throws an attempt at a reply away: a content filter blocked it, it ran past the output limit, or
 * it held nothing. The attempt is not the reply. `agy` says next whether it tries again (`awaitRetry`), and then
 * the turn waits for that attempt. Where it says nothing, no reply is coming, and the turn ends after the same short
 * wait a reply's end is given.
 */

/** An attempt thrown away in the running user turn: its text is a message of its own, and no part of the reply. */
function discardUserTurnAttempt(
  state: WakeupState,
  live: LiveSession,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  clearReplySettleTimer(state);
  // What ACP streamed past the attempt's own text is already the next try's.
  const drawn = continuedTurnText(state);
  const attempt = step.content.trim();
  const at = drawn.indexOf(attempt);
  let streamedSince = "";
  if (attempt.length > 0 && at !== -1) {
    streamedSince = drawn.slice(at + attempt.length);
  }
  live.drawer.flushOpenMessage("end_turn");
  persistFlushedTurn(state, live);
  state.userTurnText = streamedSince;
  state.hasUserTurnTextOutput = streamedSince.length > 0;
  state.pendingReplyContent = "";
  scheduleReplySettle(state, live);
}

/** An attempt thrown away in a turn `agy` began on its own; nothing is open to end while the session rests. */
function discardSelfTurnAttempt(state: WakeupState): void {
  if (state.selfTurnSource === "none") {
    return;
  }
  state.session.live?.drawer.flushOpenMessage("end_turn");
  state.hasAcpTextOutput = false;
  state.acpStepText = "";
  clearTimeout(state.acpIdleTimer);
  state.acpIdleTimer = setTimeout(() => {
    state.acpIdleTimer = undefined;
    closeSelfTurn(state, "end_turn");
  }, state.session.deps.unsolicitedIdleMs ?? DEFAULT_UNSOLICITED_IDLE_MS);
}

/** `agy` says it is trying again: nothing so far is the turn's end, and quiet is only what the new try has earned. */
function awaitRetry(state: WakeupState): void {
  clearReplySettleTimer(state);
  armAcpIdleTimer(state);
}

const SYNTHETIC_DONE_STEP: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }> = {
  kind: "tool_result",
  status: "DONE",
  content: "",
  backgroundTaskId: undefined,
  backgroundDescription: undefined,
};

/** A planner step of a turn `agy` began on its own over ACP: its reply, a step with no tool calls, ends that turn. */
function readSelfTurnPlannerStep(
  state: WakeupState,
  live: LiveSession,
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
): void {
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  if (step.isDiscarded === true) {
    discardSelfTurnAttempt(state);
    return;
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

/** A planner step of the running user turn: with no tool calls, the reply is flushed and may end the turn. */
function flushUserTurnPlannerStep(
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
    discardUserTurnAttempt(state, live, step);
    return;
  }
  if (step.toolCalls.length > 0) {
    clearReplySettleTimer(state);
    return;
  }
  clearReplySettleTimer(state);
  steerAtStepEnd(state.session);
  const drawnSoFar = continuedTurnText(state);
  const isTurnsEnd = isReplyTheTurnsEnd(state.session);
  if (isTurnsEnd) {
    drawReplyTail(state, live, step.content, drawnSoFar);
  }
  live.drawer.flushOpenMessage("end_turn");
  persistFlushedTurn(state, live);
  if (isTurnsEnd) {
    endTurnAtReply(state.session);
    return;
  }
  state.pendingReplyContent = step.content;
  state.pendingReplyDrawn = drawnSoFar;
  scheduleReplySettle(state, live);
}

/**
 * True when an ACP update outside a turn is the late repeat of a reply already drawn from the transcript, which is
 * then not drawn. Anything else ends the wait for it.
 */
function isLateReplyRepeat(state: WakeupState, update: JsonRecord): boolean {
  if (state.lateReplyTail.length === 0) {
    return false;
  }
  if (stringField(update, "sessionUpdate") !== "agent_message_chunk") {
    state.lateReplyTail = "";
    return false;
  }
  const text = stringField(recordField(update, "content"), "text") ?? "";
  const before = state.lateReplyTail;
  const late = lateReplyOf(before, text, state.hasReadLateReply);
  state.lateReplyTail = late.tail;
  state.hasReadLateReply = state.hasReadLateReply || late.tail.length < before.length;
  return late.isLate;
}

export {
  awaitRetry,
  DEFAULT_REPLY_SETTLE_MS,
  discardSelfTurnAttempt,
  finishPendingReplyIfReady,
  flushUserTurnPlannerStep,
  handleHostMessageWaiting,
  isLateReplyRepeat,
  onUserTurnAcpUpdate,
  readSelfTurnPlannerStep,
};
