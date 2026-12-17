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
import { isStreamedWhole, lateReplyOf, replyTailOf, textPastStep } from "./acp-turn-reply.policy.ts";
import { steerAtStepEnd } from "./acp-turn-steer.service.ts";
import { isTypedTurn, queuedOriginOf } from "./acp-typed-turn.policy.ts";
import { awaitReplyCopy } from "./acp-wakeup-copies.service.ts";
import {
  clearAcpIdleTimer,
  clearReplySettleTimer,
  closeSelfTurn,
  continuedTurnText,
  turnTimerOf,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * The user turn's reply step, read from `agy`'s transcript. A step with no tool calls is `agy`'s reply: its text is
 * flushed to Desktop, a message `agy` refused earlier is steered again, and when background work holds
 * `session/prompt` open the Desktop turn ends there: at once when the drawer knows that work and ACP has caught up
 * with the transcript, or when a person's message waits; otherwise after a short settle wait.
 *
 * Only the transcript decides where the turn ends. It takes the reply back with `agy`'s own record of going back to
 * work: a prompt or a task's report read, or a step with calls written. No ACP line takes it back or holds the turn
 * open: any ACP line after the reply, text, thought or call, announced or not, puts the end off by the settle wait,
 * once in all, since it may be ACP lagging the transcript. `agy` does go on past a reply with nothing read (18 of
 * 17,083 replies in recorded conversations); its next step then reaches the transcript inside the wait and takes the
 * reply back, or after it, when the turn has ended and the work is drawn as a turn of `agy`'s own. Either way the
 * person sees what happened and is never kept from sending.
 */

const DEFAULT_REPLY_SETTLE_MS = 2000;
/** What ACP may still tell, and is shown, before its late copy of a reply. */
const SHOWN_BEFORE_THE_COPY: ReadonlySet<string> = new Set(["agent_thought_chunk", "tool_call"]);

/** Draws the end of the reply ACP has not streamed yet, and remembers it so ACP's late repeat of it is known. */
/**
 * ACP may still send the reply after the transcript recorded it: the tail the transcript drew, or, when ACP streamed
 * all of it, the whole reply again. A reply ACP drew none of in this step's place is awaited as nothing. Says the tail.
 */
function expectReplyCopy(
  state: WakeupState,
  step: { readonly content: string; readonly drawn: string },
): string {
  const tail = replyTailOf(step.drawn, step.content);
  let awaited = tail;
  if (tail.length === 0 && isStreamedWhole(step)) {
    awaited = step.content.trim();
  }
  awaitReplyCopy(state, awaited, { prompt: state.session.steer.activePrompt, isThoughtDrawn: false });
  return tail;
}

/** ACP has now streamed all of the reply the turn settles on: a copy it sends again is a repeat. */
function expectCopyOfSettlingReply(state: WakeupState): void {
  const content = state.pendingReplyContent;
  if (content === undefined || state.lateReplyTail.length > 0) {
    return;
  }
  const step = { content, drawn: state.userTurnText };
  if (isStreamedWhole(step)) {
    expectReplyCopy(state, step);
  }
}

function drawReplyTail(state: WakeupState, live: LiveSession, content: string, drawn: string): void {
  const tail = expectReplyCopy(state, { content, drawn });
  if (tail.length === 0) {
    return;
  }
  live.drawer.onUpdate({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: tail } });
  state.userTurnText = drawn + tail;
  state.hasUserTurnTextOutput = true;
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
  state.replySettleTimer?.();
  const delayMs = state.session.deps.replySettleMs ?? DEFAULT_REPLY_SETTLE_MS;
  state.replySettleTimer = turnTimerOf(state.session).after(delayMs, (): void => {
    state.replySettleTimer = undefined;
    settlePendingReply(state);
  });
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

/** An ACP line after the reply puts its end off by the settle wait, once in all: it may tell of before the reply. */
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

/** Tracks user-turn ACP updates for reply-tail alignment, and puts off a pending reply's end by the settle wait. */
function onUserTurnAcpUpdate(state: WakeupState, update: JsonRecord): void {
  // Whatever `agy` sends, it is at work: a wait for it to try again is over.
  clearAcpIdleTimer(state);
  delayPendingReply(state);
  const kind = stringField(update, "sessionUpdate");
  if (kind === "agent_message_chunk") {
    const text = stringField(recordField(update, "content"), "text") ?? "";
    if (text.length > 0) {
      state.userTurnText = continuedTurnText(state) + text;
      state.hasUserTurnTextOutput = true;
      expectCopyOfSettlingReply(state);
      if (state.replySettleTimer !== undefined) {
        state.pendingReplyDrawn += text;
      }
    }
  } else if (kind === "tool_call") {
    state.userTurnText = "";
    state.hasUserTurnTextOutput = false;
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
  if (step.isDiscarded !== true) {
    state.turnStepText = step.content;
  }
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
    // What ACP said of this step is its own; the turn's reply is a later step's.
    state.userTurnText = textPastStep(state.userTurnText, step.content);
    return;
  }
  clearReplySettleTimer(state);
  steerAtStepEnd(state.session);
  const drawnSoFar = continuedTurnText(state);
  // A reply ACP streamed whole is drawn: a copy ACP sends while it settles is a repeat.
  if (isStreamedWhole({ content: step.content, drawn: drawnSoFar })) {
    expectReplyCopy(state, { content: step.content, drawn: drawnSoFar });
  }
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
 * then not drawn. A thought before any of that repeat is the ended turn's too when the transcript drew that thinking:
 * ACP tells all in `agy`'s order, and `agy` thinks before it replies, so it is not drawn again. Any other thought, and
 * a call ACP announces or answers, before the repeat is shown, and the repeat still awaited. Text that is not the
 * repeat ends the wait for it.
 */
function isLateReplyRepeat(state: WakeupState, update: JsonRecord): boolean {
  if (state.lateReplyTail.length === 0) {
    return false;
  }
  const { activePrompt, heldPrompt } = state.session.steer;
  const asked = state.lateReplyPrompt;
  const isAnotherTurn = state.session.isTurnRunning && asked !== activePrompt && asked !== heldPrompt;
  if (asked !== undefined && isAnotherTurn) {
    state.lateReplyTail = "";
    return false;
  }
  const kind = stringField(update, "sessionUpdate");
  if (kind === "agent_thought_chunk" && state.isLateThoughtRepeat && !state.hasReadLateReply) {
    return true;
  }
  // What ACP still tells before its copy of the reply, a thought or a call, is shown, and the copy still awaited. An
  // answer to a call is shown and is nothing new: the call came before the reply.
  if (kind === "tool_call_update" || (!state.hasReadLateReply && SHOWN_BEFORE_THE_COPY.has(kind ?? ""))) {
    return false;
  }
  if (kind !== "agent_message_chunk") {
    state.lateReplyTail = "";
    return false;
  }
  const text = stringField(recordField(update, "content"), "text") ?? "";
  const before = state.lateReplyTail;
  const late = lateReplyOf(before, text, state.hasReadLateReply);
  state.lateReplyTail = late.tail;
  state.hasReadLateReply = state.hasReadLateReply || late.tail !== before;
  if (late.isLate && late.tail.length === 0) {
    // That copy is whole: ACP may send another, which is a repeat too.
    state.lateReplyTail = state.lateReplyWhole;
    state.isLateThoughtRepeat = false;
  }
  return late.isLate;
}

export {
  DEFAULT_REPLY_SETTLE_MS,
  finishPendingReplyIfReady,
  flushUserTurnPlannerStep,
  handleHostMessage,
  handleHostMessageWaiting,
  isLateReplyRepeat,
  onUserTurnAcpUpdate,
};
