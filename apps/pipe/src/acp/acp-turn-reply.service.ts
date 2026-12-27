import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import { writeSessionCursor } from "./acp-session-cursor.service.ts";
import { timerOf } from "./acp-timer.service.ts";
import { discardUserTurnAttempt } from "./acp-turn-discard.service.ts";
import {
  endTurnAtReply,
  endTurnAtSettledReply,
  isDriverCaughtUp,
  isReplyReadyToEnd,
  isReplyTheTurnsEnd,
} from "./acp-turn-end.service.ts";
import { replyTailOf, textPastStep } from "./acp-turn-reply.policy.ts";
import { isTypedTurn, queuedOriginOf } from "./acp-typed-turn.policy.ts";
import { oweReplyTail } from "./acp-wakeup-copies.service.ts";
import {
  clearIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * The user turn's reply step, read from `agy`'s transcript. A step with no tool calls is `agy`'s reply: its text is
 * flushed to Desktop, a message `agy` refused earlier is steered again, and when background work holds
 * the prompt open the Desktop turn ends there: at once when the drawer knows that work and the driver has
 * caught up with the transcript, or when a person's message waits; otherwise after a short settle wait.
 *
 * Only the transcript decides where the turn ends. It takes the reply back with `agy`'s own record of going back to
 * work: a prompt or a task's report read, or a step with calls written. No driver line takes it back or holds the
 * turn open: any driver line after the reply, text, thought or call, announced or not, puts the end off by the settle
 * wait, once in all, since it may be the driver lagging the transcript. `agy` does go on past a reply with nothing
 * read (18 of 17,083 replies in recorded conversations); its next step then reaches the transcript inside the wait
 * and takes the reply back, or after it, when the turn has ended and the work is drawn as a turn of `agy`'s own.
 * Either way the person sees what happened and is never kept from sending.
 */

const DEFAULT_REPLY_SETTLE_MS = 2000;
/**
 * Draws the end of the reply the driver has not streamed yet, which the driver then owes
 * (`acp-wakeup-copies.service.ts`).
 */
function drawReplyTail(state: WakeupState, live: LiveSession, content: string, drawn: string): void {
  const tail = replyTailOf(drawn, content);
  if (tail.length === 0) {
    return;
  }
  live.drawer.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tail } });
  state.userTurnText = drawn + tail;
  state.hasUserTurnTextOutput = true;
  state.hasSaidReply ||= tail.trim().length > 0;
  oweReplyTail(state, tail);
}

function persistFlushedTurn(state: WakeupState, live: LiveSession): void {
  if (state.hasUserTurnTextOutput) {
    state.hasUserTurnTextOutput = false;
    writeSessionCursor(state.session, live);
  }
}

function flushPendingReply(state: WakeupState): void {
  const { live } = state.session;
  if (!state.isPendingReplyUnflushed || live === undefined) {
    return;
  }
  state.isPendingReplyUnflushed = false;
  live.drawer.flushOpenMessage("pause_turn");
  writeSessionCursor(state.session, live);
}

/** Cancels a pending reply when the turn continues, committing any unclosed reply message with `pause_turn`. */
function cancelPendingReply(state: WakeupState): void {
  flushPendingReply(state);
  clearReplySettleTimer(state);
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
  if (content !== null) {
    drawReplyTail(state, live, content, drawn);
  }
  endTurnAtSettledReply(state.session);
}

function scheduleReplySettle(state: WakeupState, _live: LiveSession): void {
  state.replySettleTimer?.();
  const delayMs = state.session.deps.replySettleMs ?? DEFAULT_REPLY_SETTLE_MS;
  state.replySettleTimer = timerOf(state.session.deps).after(delayMs, (): void => {
    state.replySettleTimer = undefined;
    settlePendingReply(state);
  });
}

/**
 * True when a pending reply ends the turn with no settle wait: background work holds the prompt open, or the
 * person has a message waiting. Either way only once the driver has caught up with the transcript, since an
 * announcement or an answer that lags it would otherwise be drawn as a call the turn left running.
 */
function isReplyDueNow(state: WakeupState): boolean {
  // Every driver chunk rechecks this condition. A background call alone cannot make the first chunk
  // of a stream-only reply its last. A waiting person can still end the turn immediately.
  if (state.pendingReplyContent === null && !state.isMessageWaiting) {
    return false;
  }
  if (isReplyTheTurnsEnd(state.session)) {
    return true;
  }
  return state.isMessageWaiting && isReplyReadyToEnd(state.session) && isDriverCaughtUp(state.session);
}

/** A driver line after the reply puts its end off by the settle wait, once in all: it may tell of before the reply. */
function delayPendingReply(state: WakeupState): void {
  const { live } = state.session;
  if (state.replySettleTimer === undefined || state.isReplyDelayed || live === undefined) {
    return;
  }
  state.isReplyDelayed = true;
  scheduleReplySettle(state, live);
}

/** Ends the Desktop turn immediately if a reply step already arrived and the last foreground tool or read just settled. */
function finishPendingReplyIfReady(state: WakeupState): void {
  if (state.pendingReplyContent === undefined) {
    return;
  }
  if (isReplyDueNow(state)) {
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

/**
 * Desktop says whether a person's message waits. One that waits closes an active unsolicited self-turn, or, in a
 * person's turn, is remembered so the reply ends the turn as soon as it can: at once if it is already pending.
 */
function handleHostMessageWaiting(state: WakeupState, isWaiting: boolean): void {
  if (state.session.isFinalizingTurn) {
    state.pendingPostTurnEvents.push({ kind: "message_waiting", isWaiting });
    return;
  }
  if (!isWaiting) {
    state.isMessageWaiting = false;
    return;
  }
  if (!state.session.isTurnRunning && state.selfTurnSource !== "none") {
    closeSelfTurn(state, "end_turn");
    return;
  }
  state.isMessageWaiting = state.session.isTurnRunning;
  finishPendingReplyIfReady(state);
}

/**
 * Desktop wrote a message line. A person's typed message is the one Desktop held, if it held one: no message waits
 * any more. A message from seatd's inbox, or one Desktop sent for something other than the person, is not that one.
 */
function handleHostMessage(state: WakeupState, line: JsonRecord): void {
  if (line.seatdInbox !== true && isTypedTurn({ origin: queuedOriginOf(line) })) {
    state.isMessageWaiting = false;
  }
}

function handlePendingTextChunk(state: WakeupState, text: string): void {
  const content = state.pendingReplyContent;
  if (content === undefined) {
    return;
  }
  if (content === null) {
    state.isPendingReplyUnflushed = true;
    return;
  }
  const wasMissingTail = replyTailOf(state.pendingReplyDrawn, content).length > 0;
  const isFullyDrawn = content.trim().length > 0 && state.pendingReplyDrawn.trim() === content.trim();
  if (state.isPendingReplyUnflushed && isFullyDrawn && text.trim().length > 0) {
    flushPendingReply(state);
    state.hasUserTurnTextOutput = false;
  }
  state.pendingReplyDrawn += text;
  if (wasMissingTail) {
    state.isPendingReplyUnflushed = true;
  }
}

/** Tracks user-turn driver updates for reply-tail alignment, and puts off a pending reply's end by the settle wait. */
function onUserTurnUpdate(state: WakeupState, update: JsonRecord): void {
  // Whatever `agy` sends, it is at work: a wait for it to try again is over.
  clearIdleTimer(state);
  delayPendingReply(state);
  const kind = stringField(update, "sessionUpdate");
  if (kind === "agent_message_chunk") {
    const text = stringField(recordField(update, "content"), "text") ?? "";
    if (text.length > 0) {
      // A blank piece says nothing, and takes no reply back.
      state.hasSaidReply ||= text.trim().length > 0;
      handlePendingTextChunk(state, text);
      if (!state.hasUserTurnTextOutput) {
        state.turnStepText = "";
      }
      state.userTurnText = continuedTurnText(state) + text;
      state.hasUserTurnTextOutput = true;
    }
  } else if (kind === "agent_thought_chunk") {
    flushPendingReply(state);
  } else if (kind === "tool_call") {
    state.isPendingReplyUnflushed = false;
    state.hasSaidReply = false;
    state.userTurnText = "";
    state.turnStepText = "";
    state.hasUserTurnTextOutput = false;
  }
}

function holdPendingReply(
  state: WakeupState,
  live: LiveSession,
  reply: { readonly content: string; readonly drawn: string; readonly hasTextOutput: boolean },
): void {
  state.pendingReplyContent = reply.content;
  state.pendingReplyDrawn = reply.drawn;
  if (isReplyDueNow(state)) {
    settlePendingReply(state);
    return;
  }
  if (isReplyReadyToEnd(state.session)) {
    // Keep the open message unclosed during the settle wait so a quiet end closes once with `end_turn` in `finishTurn`.
    state.isPendingReplyUnflushed = reply.hasTextOutput;
  } else {
    // Mid-turn reply that cannot end the turn yet: flush and persist immediately with nonterminal `pause_turn`.
    live.drawer.flushOpenMessage("pause_turn");
    if (reply.hasTextOutput) {
      writeSessionCursor(state.session, live);
    }
  }
  scheduleReplySettle(state, live);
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
  clearIdleTimer(state);
  if (step.isDiscarded === true) {
    // A reply that stood before this attempt no longer ends the turn: `agy` went on past it.
    clearReplySettleTimer(state);
    const drawn = continuedTurnText(state);
    // Mid-turn flush: `pause_turn` closes the block without flipping Desktop's renderer to `endTurnSeen`.
    live.drawer.flushOpenMessage("pause_turn");
    persistFlushedTurn(state, live);
    discardUserTurnAttempt(state, drawn, step);
    return;
  }
  if (step.toolCalls.length > 0) {
    cancelPendingReply(state);
    // What the driver said of this step is its own; the turn's reply is a later step's.
    state.userTurnText = textPastStep(state.userTurnText, step.content);
    state.turnStepText = "";
    return;
  }
  cancelPendingReply(state);
  if (step.isTruncated === true) {
    // Even after waiting for the full file we only have a preview. Let the driver supply the words during
    // the normal settle window. No preview can finish a reply or count as text the driver owes us.
    state.pendingReplyContent = null;
    state.isPendingReplyUnflushed = state.hasUserTurnTextOutput;
    finishPendingReplyIfReady(state);
    return;
  }
  // The turn's text is this reply's until the driver says more, which then begins the text no step records yet.
  state.turnStepText = step.content;
  state.session.interaction.replyStep(live.connection, step.content);
  const drawn = continuedTurnText(state);
  const hasTextOutput = state.hasUserTurnTextOutput;
  state.hasUserTurnTextOutput = false;
  if (isReplyTheTurnsEnd(state.session)) {
    drawReplyTail(state, live, step.content, drawn);
    endTurnAtReply(state.session);
    return;
  }
  holdPendingReply(state, live, { content: step.content, drawn, hasTextOutput });
}

export {
  cancelPendingReply,
  DEFAULT_REPLY_SETTLE_MS,
  finishPendingReplyIfReady,
  flushUserTurnPlannerStep,
  handleHostMessage,
  handleHostMessageWaiting,
  onUserTurnUpdate,
};
