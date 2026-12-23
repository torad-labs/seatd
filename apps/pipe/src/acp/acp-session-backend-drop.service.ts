import type { AcpAnswer } from "./acp.types.ts";
import forms from "./acp-agy-recovery.json" with { type: "json" };
import { stopReasonOf } from "./acp-control.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { withPromptCopy } from "./acp-prompt-reads.policy.ts";
import { noteOwnPrompt } from "./acp-read-table.service.ts";
import { answerOfRefusedOpener } from "./acp-refused-opener.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { drawDrop, startReply } from "./acp-session-notices.service.ts";
import { watchFinish } from "./acp-steer-read.service.ts";
import { timerOf } from "./acp-timer.service.ts";
import { isNativeEndTurn, turnAnswer } from "./acp-turn-end.service.ts";
import { showSteered } from "./acp-turn-prompt.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";

/** Six waits total 126 seconds, enough for a two-minute routing outage even when failures are immediate. */
const FIRST_DELAY_MS = 2000;
const MAX_DELAY_MS = 64_000;
const MULTIPLIER = 2;
const CANCELLED: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };

type Turn = NonNullable<AcpSessionState["promptStop"]>;
type Drop = NonNullable<Turn["drop"]>;
type Finish = Extract<AcpAnswer, { kind: "result" }>;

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

/** The turn is still open on the `agy` that held it, which can be asked to go on. */
function isStillOpen(state: AcpSessionState, live: LiveSession): boolean {
  return (
    state.live === live &&
    state.pendingDeadConnection === undefined &&
    state.isTurnRunning &&
    !state.steer.isPlannerCancelled
  );
}

/**
 * No card waits on the person and no call on its answer: `agy` is never asked to go on past one, as it may make the
 * call again. Asked once the wait is over, not before: `agy`'s transcript can say that a command went to the
 * background after the call made on it was dropped.
 */
function isSettled(state: AcpSessionState, live: LiveSession): boolean {
  return (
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
  startReply(state, live);
  // A message `agy` read while the notice was kept back comes before what `agy` says next.
  showSteered(state);
  const isPlanMode = state.permissionMode === "plan";
  noteOwnPrompt(state.steer, prompt, { isPlanMode });
  state.steer.reads = withPromptCopy(state.steer.reads, uuid, prompt, { isPlanMode });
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
  turn.drop = undefined;
  return CANCELLED;
}

/** The turn ends on the notice `drop`, shown now if it was not as the turn's `agy` was let go of. */
function failedOn(state: AcpSessionState, answer: Finish, drop: Drop): AcpAnswer {
  drawDrop(state);
  return { ...answer, backendError: drop.text.trim() };
}

/** `agy` finished the prompt. A reply it gave with the prompt still open, a refusal and a cancel are other ends. */
function isFinish(answer: AcpAnswer): answer is Finish {
  return answer.kind === "result" && (isNativeEndTurn(answer) || stopReasonOf(answer.result) === undefined);
}

async function recoverBackendDrop(
  state: AcpSessionState,
  live: LiveSession,
  answer: AcpAnswer,
  attempt?: { readonly delay: number; readonly uuid: string },
): Promise<AcpAnswer> {
  const turn = state.promptStop;
  const drop = turn?.drop;
  if (turn === undefined || drop === undefined || state.isClosed) {
    return answer;
  }
  if (!isFinish(answer)) {
    drawDrop(state);
    return answer;
  }
  if (turn.isStopped) {
    return stopped(turn);
  }
  const delay = attempt?.delay ?? FIRST_DELAY_MS;
  if (delay > MAX_DELAY_MS || !isStillOpen(state, live)) {
    return failedOn(state, answer, drop);
  }
  const text = drop.text.trim();
  state.deps.log(`seatd-pipe: agy's backend dropped the turn (${text}); asking agy to go on in ${delay} ms`);
  await waitForRetry(state, turn, delay);
  if (turn.isStopped) {
    return stopped(turn);
  }
  if (state.isClosed) {
    return answer;
  }
  if (!(isStillOpen(state, live) && isSettled(state, live))) {
    // A newer notice may have taken the place of the one the wait began on.
    return failedOn(state, answer, turn.drop ?? drop);
  }
  turn.drop = undefined;
  const uuid = attempt?.uuid ?? state.deps.uuid();
  const next = await continuePrompt(state, live, uuid);
  return await recoverBackendDrop(state, live, next, { delay: delay * MULTIPLIER, uuid });
}

export { recoverBackendDrop };
