import type { JsonRecord } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import type { PostTurnEvent } from "./acp-post-turn.types.ts";
import type { WaitingAsk } from "./acp-session-state.types.ts";
import { askAllHeld, askHeld } from "./acp-waiting-asks.service.ts";
import { trackAcpUpdateState } from "./acp-wakeup-acp-state.service.ts";
import { discardLateReply, passLateReply, releaseLateReply } from "./acp-wakeup-copies.service.ts";
import {
  armAcpIdleTimer,
  closeSelfTurn,
  openSelfTurn,
  type WakeupState,
} from "./acp-wakeup-state.service.ts";

/*
 * What `agy` says over ACP while no person's turn is open (`acp-wakeup.service.ts`): a line that begins `agy` saying
 * something of its own opens its own turn at once and is drawn live, but for ACP's copy of a reply the transcript drew
 * in its place (`acp-wakeup-copies.service.ts`). The quiet after its text ends that turn, as the quiet after any line
 * does while no step of the transcript was read; otherwise the transcript's next reply does, or `agy`'s answer to the
 * prompt it held (`acp-wakeup.service.ts`). A step read later records what was drawn and is passed over.
 */

/** The updates with which `agy` begins saying something of its own. */
const SELF_TURN_TRIGGERS: ReadonlySet<string> = new Set([
  "agent_message_chunk",
  "agent_thought_chunk",
  "tool_call",
]);

/** Draws an ACP line in the turn `agy` began on its own, opening that turn over ACP if it is not open yet. */
function drawAcpLine(state: WakeupState, kind: string, update: JsonRecord): void {
  const live = openSelfTurn(state, "acp");
  if (live === undefined) {
    return;
  }
  trackAcpUpdateState(state, kind, update);
  live.drawer.onUpdate(update, "acp");
  armAcpIdleTimer(state);
}

/** Draws one ACP line said while no person's turn is open. */
function drawOwnLine(state: WakeupState, update: JsonRecord): void {
  const { live } = state.session;
  if (live === undefined) {
    return;
  }
  const kind = stringField(update, "sessionUpdate") ?? "";
  if (kind === "tool_call_update" && state.selfTurnSource !== "acp") {
    live.drawer.onAcpUpdateOutsideTurn(update);
    return;
  }
  if (!SELF_TURN_TRIGGERS.has(kind) && state.selfTurnSource !== "acp") {
    return;
  }
  if (state.selfTurnSource === "transcript") {
    closeSelfTurn(state, "end_turn", { shouldKick: false });
  }
  drawAcpLine(state, kind, update);
}

/** An ACP line said while no person's turn is open: drawn, with what it releases of a withheld owed reply first. */
function drawUnsolicitedLine(state: WakeupState, update: JsonRecord): void {
  for (const line of passLateReply(state, update)) {
    drawOwnLine(state, line);
  }
}

/**
 * A new turn begins: nothing ACP owed survives it, and what was withheld as its start is drawn, in order, in a turn of
 * `agy`'s own. True when that left a turn of `agy`'s own open over ACP.
 */
function releaseOwedReply(state: WakeupState): boolean {
  const withheld = releaseLateReply(state);
  for (const line of withheld) {
    drawOwnLine(state, line);
  }
  return withheld.length > 0 && state.selfTurnSource === "acp";
}

/** The session is about to close: what was withheld is drawn while it still can be, in a turn that ends with it. */
function drawWithheldAtClose(state: WakeupState): void {
  if (releaseOwedReply(state)) {
    closeSelfTurn(state, "end_turn", { shouldKick: false });
  }
}

/**
 * `agy` asks the person something. ACP sends lines in order, so a copy it owed of an ended turn's reply would have come
 * before this: nothing is owed any more. A message sent while the card is open begins no turn, so it could not say so,
 * and what `agy` said next would be discarded as that copy's start (#481).
 */
function endOwedReplyAtAsk(state: WakeupState, ask?: WaitingAsk): void {
  const { live, isClosed, steer, isFinalizingTurn } = state.session;
  if (live === undefined || isClosed || steer.cancellingPrompt !== undefined) {
    return;
  }
  if (isFinalizingTurn) {
    state.pendingPostTurnEvents.push({ kind: "asked", ask });
  } else {
    releaseOwedReply(state);
  }
}

function applyStopSelfTurn(state: WakeupState, isCancelling: boolean): void {
  if (state.selfTurnSource === "acp" && isCancelling && state.acpStepText.trim().length > 0) {
    state.hasCancelledSelfTurn = true;
  }
  closeSelfTurn(state, "cancelled");
}

function replayPostTurnEvent(state: WakeupState, event: PostTurnEvent): void {
  if (event.kind === "update") {
    drawUnsolicitedLine(state, event.update);
    return;
  }
  if (event.kind === "interrupt") {
    applyStopSelfTurn(state, event.isCancelling);
    return;
  }
  if (event.kind === "message_waiting") {
    if (!event.isWaiting) {
      state.isMessageWaiting = false;
    } else if (state.selfTurnSource !== "none") {
      closeSelfTurn(state, "end_turn");
    }
    return;
  }
  if (event.kind === "asked") {
    releaseOwedReply(state);
    if (event.ask !== undefined) {
      askHeld(state.session, event.ask);
    }
    return;
  }
  discardLateReply(state);
  if (state.selfTurnSource === "acp") {
    closeSelfTurn(state, "end_turn");
  }
}

/**
 * Replays post-turn ACP updates, held-prompt answers, interrupts, and waiting-message notices buffered while a user
 * turn finalized asynchronously, in exact arrival order; discards them if the turn stayed open (`!isAnswered`), but for
 * what `agy` asked, which it waits on.
 */
function drainPostTurnEvents(state: WakeupState, isAnswered: boolean): void {
  const events = state.pendingPostTurnEvents.splice(0);
  const { live, isClosed } = state.session;
  if (isAnswered && live !== undefined && !isClosed) {
    for (const event of events) {
      replayPostTurnEvent(state, event);
    }
  }
  askAllHeld(state.session);
}

export {
  applyStopSelfTurn,
  drainPostTurnEvents,
  drawUnsolicitedLine,
  drawWithheldAtClose,
  endOwedReplyAtAsk,
  releaseOwedReply,
};
