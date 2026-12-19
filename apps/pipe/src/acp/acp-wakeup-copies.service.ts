import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { noteStepUsage } from "./acp-session-context.service.ts";
import { lateReplyOf, replyTailOf } from "./acp-turn-reply.policy.ts";
import type { WakeupState } from "./acp-wakeup-state.service.ts";

/*
 * What a turn already drew that one of `agy`'s two channels may still send after it (`acp-wakeup.service.ts`).
 *
 * `agy` streams a step's text over ACP and then writes the step to its transcript: in every capture of a real `agy`
 * the stream was whole before the step could be read, and no text was ever streamed twice. So the transcript records
 * later what ACP drew, and that record is passed over (`pastRecentTurn`). The one copy ACP can owe is the end of a
 * reply the transcript drew because ACP's copy had not been read yet when the person's turn ended (`oweReplyTail`).
 * The captures show the order `agy` sends in, not the order this reads in: ACP's pipe and the transcript file are two
 * channels read apart, and under load the file can be read first. That is the case this record covers, so the
 * captures are no reason to remove it. A chunk that may be its start, or a thought before it, is withheld: it is drawn
 * in order the moment the text goes elsewhere or something shows it is new (another line, a transcript step, a wake,
 * a person's turn), and is discarded once the whole owed end has come, or when `agy` answers the prompt it held (ACP
 * sends a prompt's lines before its answer, so they were the drawn turn's). Nothing owed outlives a new turn.
 */

/** ACP still owes `tail`, which the transcript drew in its place. */
function oweReplyTail(state: WakeupState, tail: string): void {
  state.lateReplyTail = tail;
  state.hasReadLateReply = false;
  state.lateReplyWithheld.length = 0;
}

/** Nothing is owed any more: what was withheld as the start of the owed end is given back, to be drawn in order. */
function releaseLateReply(state: WakeupState): JsonRecord[] {
  state.lateReplyTail = "";
  state.hasReadLateReply = false;
  return state.lateReplyWithheld.splice(0);
}

/**
 * `agy` answered the prompt it held, or the cancel a Stop sent it: ACP sends a prompt's lines before its answer, so what
 * was withheld as the start of the owed end belonged to the turn the transcript drew, and is discarded with it.
 */
function discardLateReply(state: WakeupState): void {
  state.lateReplyTail = "";
  state.hasReadLateReply = false;
  state.lateReplyWithheld.length = 0;
}

/**
 * The ACP lines to draw now, in order, for `update`, said while no turn is open: none while it may be the start of the
 * owed end, or when it completes that end; else what was withheld, then `update`.
 */
function passLateReply(state: WakeupState, update: JsonRecord): JsonRecord[] {
  if (state.lateReplyTail.length === 0) {
    return [update];
  }
  const kind = stringField(update, "sessionUpdate");
  if (kind === "agent_thought_chunk" && !state.hasReadLateReply) {
    // `agy` thinks before it replies, so a thought before any of the owed end may be the ended turn's own.
    state.lateReplyWithheld.push(update);
    return [];
  }
  if (kind !== "agent_message_chunk") {
    return [...releaseLateReply(state), update];
  }
  const text = stringField(recordField(update, "content"), "text") ?? "";
  const late = lateReplyOf(state.lateReplyTail, text, state.hasReadLateReply);
  if (!late.isLate) {
    return [...releaseLateReply(state), update];
  }
  state.hasReadLateReply = state.hasReadLateReply || late.tail.length < state.lateReplyTail.length;
  state.lateReplyTail = late.tail;
  if (late.tail.length === 0) {
    // The whole owed end came: it was drawn from the transcript, and this is that end again.
    state.lateReplyWithheld.length = 0;
    return [];
  }
  state.lateReplyWithheld.push(update);
  return [];
}

type PlannerStep = Extract<WakeupTranscriptStep, { readonly kind: "planner" }>;

/**
 * A planner step read after turns ended, past what they already drew: none when its text was drawn since the last
 * step recorded, late or again; its calls alone when it is a step of calls whose text was drawn; else the step. What
 * was drawn past its text is still awaited; a step that records none of it ends the wait.
 */
function pastRecentTurn(state: WakeupState, step: PlannerStep): PlannerStep | undefined {
  const drawn = state.recentTurnDedup ?? "";
  const stoppedPrefix = state.stoppedAcpText;
  const said = step.content.trim();
  state.recentTurnDedup = undefined;
  state.stoppedAcpText = "";
  const at = drawn.indexOf(said);
  if (said.length === 0 || at === -1) {
    if (said.length > 0 && stoppedPrefix.length > 0) {
      const tail = replyTailOf(stoppedPrefix, step.content);
      if (tail.length > 0) {
        return { ...step, content: tail };
      }
    }
    return step;
  }
  const rest = drawn.slice(at + said.length);
  if (rest.trim().length > 0) {
    state.recentTurnDedup = rest;
  }
  if (step.toolCalls.length > 0) {
    return { ...step, content: "" };
  }
  if (step.usage !== undefined) {
    noteStepUsage(state.session, step.usage);
  }
  return undefined;
}

export { discardLateReply, oweReplyTail, passLateReply, pastRecentTurn, releaseLateReply };
