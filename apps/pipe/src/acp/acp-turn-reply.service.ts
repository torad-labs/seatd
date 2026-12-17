import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import { discardUserTurnAttempt } from "./acp-turn-discard.service.ts";
import {
  endTurnAtReply,
  endTurnAtSettledReply,
  isAcpCaughtUp,
  isReplyReadyToEnd,
  isReplyTheTurnsEnd,
} from "./acp-turn-end.service.ts";
import { isReplyStreamed, lateReplyOf, replyTailOf } from "./acp-turn-reply.policy.ts";
import { steerAtStepEnd } from "./acp-turn-steer.service.ts";
import {
  clearAcpIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * The user turn's reply step, read from `agy`'s transcript. A step with no tool calls is `agy`'s reply: its text is
 * flushed to Desktop, a message `agy` refused earlier is steered again, and when background work holds
 * `session/prompt` open the Desktop turn ends there: at once when the drawer knows that work and ACP has caught up
 * with the transcript, or when a person's message waits; otherwise after a short settle wait.
 *
 * Once the reply is known, the transcript takes it back with `agy`'s own record of going back to work: a prompt or a
 * task's report read, or a step with calls written. ACP takes it back only with what can be nothing but `agy` going
 * on past its reply on its own, which `agy` does with no read (18 of 17,083 replies in recorded conversations), its
 * transcript silent until the next step is written: a thought, or a call the transcript never recorded, once ACP has
 * streamed the whole reply. ACP is one stream in `agy`'s order, so nothing of before the reply comes after it there.
 * Any other ACP activity may be ACP lagging the transcript, telling of what came before the reply: it puts off the
 * end by the settle wait, once, and never cancels it.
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

/**
 * True when a pending reply ends the turn with no settle wait: background work holds `session/prompt` open, or the
 * person has a message waiting. Either way only once ACP has caught up with the transcript, since an announcement or
 * an answer that lags it would otherwise be drawn as a call the turn left running.
 */
function isReplyDueNow(state: WakeupState): boolean {
  if (isReplyTheTurnsEnd(state.session)) {
    return true;
  }
  return state.isMessageWaiting && isReplyReadyToEnd(state.session) && isAcpCaughtUp(state.session);
}

/** ACP activity that may tell of what came before the reply puts its end off by the settle wait, once. */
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
  if (!isWaiting) {
    state.isMessageWaiting = false;
    return;
  }
  if (!state.session.isTurnRunning && state.selfTurnSource !== "none") {
    closeSelfTurn(state, "end_turn");
    return;
  }
  state.isMessageWaiting = state.session.isTurnRunning;
  state.promptsBeforeWaiting = new Set(state.session.steer.unreadPrompts);
  finishPendingReplyIfReady(state);
}

/**
 * `agy` read a prompt of the turn. One the turn was given after Desktop said a message waits is that message, now
 * part of the turn, so no message waits any more: the turn's end has nothing to make way for.
 */
function noteMessageRead(state: WakeupState, read: string | undefined): void {
  if (read !== undefined && !state.promptsBeforeWaiting.has(read)) {
    state.isMessageWaiting = false;
  }
}

/**
 * A thought or a call ACP tells of while a reply is pending: `agy` going on past the reply takes it back, and
 * anything that may be of before it puts the end off (the header says how they are told apart).
 */
function readAcpAfterReply(state: WakeupState, kind: string): void {
  const content = state.pendingReplyContent;
  if (content === undefined) {
    return;
  }
  const { background } = state.session.steer;
  const isRecordedCall = kind === "tool_call" && background.announced.size < background.callsMade;
  if (!isRecordedCall && isReplyStreamed(state.pendingReplyDrawn, content)) {
    clearReplySettleTimer(state);
    return;
  }
  delayPendingReply(state);
}

/** Tracks user-turn ACP updates for reply-tail alignment, and puts off a pending reply's end by the settle wait. */
function onUserTurnAcpUpdate(state: WakeupState, update: JsonRecord): void {
  // Whatever `agy` sends, it is at work: a wait for it to try again is over.
  clearAcpIdleTimer(state);
  const kind = stringField(update, "sessionUpdate");
  if (kind === "agent_message_chunk") {
    const text = stringField(recordField(update, "content"), "text") ?? "";
    if (text.length > 0) {
      state.userTurnText = continuedTurnText(state) + text;
      state.hasUserTurnTextOutput = true;
      if (state.replySettleTimer !== undefined) {
        state.pendingReplyDrawn += text;
        delayPendingReply(state);
      }
    }
  } else if (kind === "tool_call" || kind === "agent_thought_chunk") {
    readAcpAfterReply(state, kind);
    if (kind === "tool_call") {
      state.userTurnText = "";
      state.hasUserTurnTextOutput = false;
    }
  }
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
  clearAcpIdleTimer(state);
  if (step.isDiscarded === true) {
    // A reply that stood before this attempt no longer ends the turn: `agy` went on past it.
    clearReplySettleTimer(state);
    const drawn = continuedTurnText(state);
    live.drawer.flushOpenMessage("end_turn");
    persistFlushedTurn(state, live);
    discardUserTurnAttempt(state, drawn, step);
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
  if (isReplyDueNow(state)) {
    settlePendingReply(state);
    return;
  }
  scheduleReplySettle(state, live);
}

/**
 * True when an ACP update outside a turn is the late repeat of a reply already drawn from the transcript, which is
 * then not drawn. A thought before any of that repeat is the ended turn's too: ACP tells all in `agy`'s order, and
 * `agy` thinks before it replies, so it is never `agy` going on past the reply. Anything else ends the wait for it.
 */
function isLateReplyRepeat(state: WakeupState, update: JsonRecord): boolean {
  if (state.lateReplyTail.length === 0) {
    return false;
  }
  const kind = stringField(update, "sessionUpdate");
  if (kind === "agent_thought_chunk" && !state.hasReadLateReply) {
    return true;
  }
  if (kind !== "agent_message_chunk") {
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
  DEFAULT_REPLY_SETTLE_MS,
  finishPendingReplyIfReady,
  flushUserTurnPlannerStep,
  handleHostMessageWaiting,
  isLateReplyRepeat,
  noteMessageRead,
  onUserTurnAcpUpdate,
};
