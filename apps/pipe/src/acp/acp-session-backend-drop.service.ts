import type { AgentAnswer } from "./acp.types.ts";
import forms from "./acp-agy-recovery.json" with { type: "json" };
import { isBackendDrop } from "./acp-agy-recovery.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { withPromptSent } from "./acp-prompt-reads.policy.ts";
import { noteOwnPrompt } from "./acp-read-table.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { watchFinish } from "./acp-steer-read.service.ts";
import { timerOf } from "./acp-timer.service.ts";
import { turnAnswer } from "./acp-turn-end.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";

/*
 * A person's turn that failed because `agy`'s backend dropped a call of it: `agy` is asked, after a wait, to go on
 * with it, in the same conversation and the same Desktop turn. `agy` tries a call again by itself for minutes before
 * it gives the turn up.
 */

/** Six waits total 126 seconds, enough for a two-minute routing outage even when failures are immediate. */
const FIRST_DELAY_MS = 2000;
const MAX_DELAY_MS = 64_000;
const MULTIPLIER = 2;
const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };

type Turn = NonNullable<AcpSessionState["promptStop"]>;

async function waitForRetry(
  state: AcpSessionState,
  turn: Turn,
  wait: { readonly delay: number; readonly reason: string },
): Promise<void> {
  const over = Promise.withResolvers<void>();
  const cancel = timerOf(state.deps).after(wait.delay, over.resolve);
  turn.backoff = { reason: wait.reason, end: over.resolve };
  try {
    await over.promise;
  } finally {
    cancel();
    turn.backoff = undefined;
  }
}

function canContinue(state: AcpSessionState, live: LiveSession): boolean {
  return (
    state.live === live &&
    state.pendingDeadConnection === undefined &&
    state.isTurnRunning &&
    state.pendingPermissions.size === 0 &&
    state.steer.openForegroundTools.size === 0 &&
    !live.drawer.hasUnansweredTools()
  );
}

/** What `agy` says next is a message of its own, and what it said before is no part of the turn's reply. */
function startReply(state: AcpSessionState, live: LiveSession): void {
  live.drawer.flushOpenMessage("pause_turn");
  state.interaction.restartReply(live.connection, "");
  state.hookState.lastAssistantText = "";
}

/**
 * The failed prompt already entered the conversation, so only a private continuation goes to `agy`. Its read is known
 * by an identity of its own, so that it is taken for no message's, and the Desktop turn, drawer, input receipts, tool
 * results and Stop owner stay as they are.
 */
async function continuePrompt(state: AcpSessionState, live: LiveSession): Promise<AgentAnswer> {
  const blocks = [{ type: "text", text: forms.continuation }];
  state.wakeup?.beforeUserTurn();
  startReply(state, live);
  const isPlan = state.permissionMode === "plan";
  const uuid = state.deps.uuid();
  noteOwnPrompt(state.steer, blocks, { isPlanMode: isPlan });
  state.steer.reads = withPromptSent(state.steer.reads, uuid, blocks, { isPlanMode: isPlan });
  const answer = live.connection.prompt({ blocks, context: [], isPlan });
  const active = { uuid, answer, isAnswered: false, previous: undefined };
  state.steer.activePrompt = active;
  state.steer.unreadPrompts = [uuid];
  state.steer.replied = Promise.withResolvers<void>();
  watchFinish(state, active);
  // A message sent during the wait joins the turn now, as one waiting when a turn begins does.
  steerQueuedUser(state);
  return await turnAnswer(state);
}

/** The answer the turn ends with: `answer`, or that of the call `agy` was asked to make again. */
async function recoverBackendDrop(
  state: AcpSessionState,
  live: LiveSession,
  answer: AgentAnswer,
  delay: number = FIRST_DELAY_MS,
): Promise<AgentAnswer> {
  const turn = state.promptStop;
  if (turn === undefined || answer.kind !== "refused" || !isBackendDrop(answer)) {
    return answer;
  }
  if (turn.isStopped) {
    return CANCELLED;
  }
  if (state.isClosed || delay > MAX_DELAY_MS || !canContinue(state, live)) {
    return answer;
  }
  const reason = answer.message;
  state.deps.log(
    `seatd-pipe: agy's backend dropped the turn (${reason}); asking agy to go on in ${delay} ms`,
  );
  await waitForRetry(state, turn, { delay, reason });
  if (turn.isStopped) {
    return CANCELLED;
  }
  if (state.isClosed || !canContinue(state, live)) {
    return answer;
  }
  return await recoverBackendDrop(state, live, await continuePrompt(state, live), delay * MULTIPLIER);
}

/** The session closes while a turn waits to go on: its transcript says why the turn stopped while it still can. */
function drawDrop(state: AcpSessionState): void {
  const reason = state.promptStop?.backoff?.reason;
  if (reason !== undefined && state.live !== undefined) {
    state.live.drawer.onUpdate({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: reason },
    });
    startReply(state, state.live);
  }
}

export { drawDrop, recoverBackendDrop };
