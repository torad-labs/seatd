import type { WakeupTranscriptStep } from "./acp.types.ts";
import { timerOf } from "./acp-timer.service.ts";
import { endTurnAtSettledReply } from "./acp-turn-end.service.ts";
import { streamedPastAttempt } from "./acp-turn-reply.policy.ts";
import { clearAcpIdleTimer, closeSelfTurn, type WakeupState } from "./acp-wakeup-state.service.ts";

/*
 * `agy` sometimes throws an attempt at a reply away: a content filter blocked it, it ran past the output limit, or it
 * held nothing. The attempt is not the reply, so it ends no turn. `agy` then usually tries again and says so in a
 * note, but a note is no promise: after its last note it may give up and write nothing more.
 *
 * So an attempt thrown away, and each note after it, starts a wait for `agy` to try again. Whatever `agy` does next
 * (a thought, a tool call, text, a step that stands) ends the wait, and the turn goes on for as long as that takes.
 * The wait is longer than the gap `agy` leaves between two notes while it is still trying (4 to 54 s in its own
 * transcripts), so it runs out only once `agy` has stopped, and then the turn is over: no reply is coming. A wait
 * that runs out with no turn open ends nothing, and the start of every turn ends a wait left from before it.
 */

/** How long a turn waits for `agy` to try again before it is taken as over. */
const DEFAULT_RETRY_WAIT_MS = 90_000;

type PlannerStep = Extract<WakeupTranscriptStep, { readonly kind: "planner" }>;

/** Waits for `agy` to try again, and ends the turn that is open, its own or the person's, if it does not. */
function awaitRetry(state: WakeupState): void {
  clearAcpIdleTimer(state);
  const waitMs = state.session.deps.retryWaitMs ?? DEFAULT_RETRY_WAIT_MS;
  state.acpIdleTimer = timerOf(state.session.deps).after(waitMs, (): void => {
    state.acpIdleTimer = undefined;
    closeSelfTurn(state, "end_turn");
    endTurnAtSettledReply(state.session);
  });
}

/**
 * An attempt thrown away in the running user turn, once its text is closed as a message of its own: of all the turn
 * had `drawn`, only what ACP streamed past the attempt counts toward the reply.
 */
function discardUserTurnAttempt(state: WakeupState, drawn: string, step: PlannerStep): void {
  const streamedSince = streamedPastAttempt(drawn, step.content);
  if (state.session.live !== undefined) {
    state.session.interaction.restartReply(state.session.live.connection, streamedSince);
  }
  state.userTurnText = streamedSince;
  state.hasSaidReply &&= streamedSince.trim().length > 0;
  state.hasUserTurnTextOutput = streamedSince.length > 0;
  awaitRetry(state);
}

/** An attempt thrown away outside the person's turn: what `agy` streamed of it is a message of its own. */
function discardSelfTurnAttempt(state: WakeupState): void {
  // While the session rests no turn is open to end. A wait begun then would run into the person's next turn.
  if (state.selfTurnSource === "none") {
    return;
  }
  state.session.live?.drawer.flushOpenMessage("pause_turn");
  if (state.session.live !== undefined) {
    state.session.interaction.restartReply(state.session.live.connection, "");
  }
  state.hasAcpTextOutput = false;
  state.acpStepText = "";
  awaitRetry(state);
}

/**
 * `agy`'s note that a model call or an attempt failed. A wait already under way starts over, and a turn `agy` began
 * on its own with no tool running starts one: the note may be the last thing `agy` writes.
 */
function readRetryNote(state: WakeupState): void {
  const isOwnTurnBetweenTools = state.selfTurnSource !== "none" && state.openAcpTools.size === 0;
  if (isOwnTurnBetweenTools || state.acpIdleTimer !== undefined) {
    awaitRetry(state);
  }
}

export { awaitRetry, discardSelfTurnAttempt, discardUserTurnAttempt, readRetryNote };
