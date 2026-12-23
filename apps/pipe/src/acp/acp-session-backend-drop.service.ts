import type { AcpAnswer } from "./acp.types.ts";
import forms from "./acp-agy-recovery.json" with { type: "json" };
import { isBackendDrop } from "./acp-agy-recovery.policy.ts";
import { stopReasonOf } from "./acp-control.policy.ts";
import { notePromptSent } from "./acp-inbox-cancel.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { noteOwnPrompt } from "./acp-read-table.service.ts";
import { answerOfRefusedOpener } from "./acp-refused-opener.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { flushWarning } from "./acp-session-notices.service.ts";
import { watchFinish } from "./acp-steer-read.service.ts";
import { timerOf } from "./acp-timer.service.ts";
import { isNativeEndTurn, turnAnswer } from "./acp-turn-end.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";

/** Six waits total 126 seconds, enough for a two-minute routing outage even when failures are immediate. */
const FIRST_DELAY_MS = 2000;
const MAX_DELAY_MS = 64_000;
const MULTIPLIER = 2;
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };

type Turn = NonNullable<AcpSessionState["promptStop"]>;

async function waitForRetry(state: AcpSessionState, turn: Turn, delay: number): Promise<void> {
  const wait = Promise.withResolvers<void>();
  const cancel = timerOf(state.deps).after(delay, wait.resolve);
  turn.endBackoff = wait.resolve;
  try {
    await wait.promise;
  } finally {
    cancel();
    turn.endBackoff = undefined;
  }
}

function canContinue(state: AcpSessionState, live: LiveSession): boolean {
  return (
    state.live === live &&
    state.pendingDeadConnection === undefined &&
    state.isTurnRunning &&
    !state.steer.isPlannerCancelled &&
    state.pendingPermissions.size === 0 &&
    state.steer.openForegroundTools.size === 0 &&
    !live.drawer.hasUnansweredTools()
  );
}

/**
 * The failed prompt already entered the conversation. Only a private continuation goes to agy. Give its
 * transcript read its own identity so it cannot acknowledge a later steer, and keep the original Desktop
 * turn, drawer, input receipts, tool results and Stop owner throughout.
 */
async function continuePrompt(state: AcpSessionState, live: LiveSession, uuid: string): Promise<AcpAnswer> {
  const prompt = [{ type: "text", text: forms.continuation }];
  state.wakeup?.beforeUserTurn();
  // What agy said before the drop is a message of its own, and no part of the turn's reply.
  live.drawer.flushOpenMessage("pause_turn");
  state.interaction.restartReply(live.connection, "");
  noteOwnPrompt(state.steer, prompt, { isPlanMode: state.permissionMode === "plan" });
  notePromptSent(state, uuid, prompt);
  const answer = live.connection.request("session/prompt", { sessionId: live.acpSessionId, prompt });
  const active = { uuid, answer, isAnswered: false, previous: undefined };
  state.steer.activePrompt = active;
  state.steer.unreadPrompts = [uuid];
  state.steer.replied = Promise.withResolvers<void>();
  watchFinish(state, active);
  // A message sent during the wait joins the turn now, as one waiting when a turn begins does.
  steerQueuedUser(state, { isFreshOnly: true });
  return await answerOfRefusedOpener(await turnAnswer(state), answer);
}

function stopped(turn: Turn): AcpAnswer {
  turn.warning = undefined;
  return CANCELLED;
}

/** A synthetic reply, refusal or explicit cancellation is never evidence of a recoverable prompt end. */
function endedWithDrop(answer: AcpAnswer, text: string): answer is Extract<AcpAnswer, { kind: "result" }> {
  if (answer.kind !== "result" || !isBackendDrop(text)) {
    return false;
  }
  return isNativeEndTurn(answer) || stopReasonOf(answer.result) === undefined;
}

async function recoverBackendDrop(
  state: AcpSessionState,
  live: LiveSession,
  answer: AcpAnswer,
  attempt?: { readonly delay: number; readonly uuid: string },
): Promise<AcpAnswer> {
  const turn = state.promptStop;
  if (turn?.warning === undefined || state.isClosed) {
    return answer;
  }
  const text = turn.warning.trim();
  if (!endedWithDrop(answer, text)) {
    flushWarning(state);
    return answer;
  }
  if (turn.isStopped) {
    return stopped(turn);
  }
  const failed = (): AcpAnswer => {
    flushWarning(state);
    return { ...answer, backendError: text };
  };
  const delay = attempt?.delay ?? FIRST_DELAY_MS;
  if (delay > MAX_DELAY_MS || !canContinue(state, live)) {
    return failed();
  }
  state.deps.log(`seatd-pipe: agy's backend dropped the turn (${text}); asking agy to go on in ${delay} ms`);
  await waitForRetry(state, turn, delay);
  if (turn.isStopped) {
    return stopped(turn);
  }
  if (turn.warning === undefined || state.isClosed) {
    return answer;
  }
  if (!canContinue(state, live)) {
    return failed();
  }
  turn.warning = undefined;
  const uuid = attempt?.uuid ?? state.deps.uuid();
  const next = await continuePrompt(state, live, uuid);
  return await recoverBackendDrop(state, live, next, { delay: delay * MULTIPLIER, uuid });
}

export { recoverBackendDrop };
