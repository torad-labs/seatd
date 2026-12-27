import type { AgentAnswer } from "./acp.types.ts";
import forms from "./acp-agy-recovery.json" with { type: "json" };
import { isBackendDrop } from "./acp-agy-recovery.policy.ts";
import { hasBlockingCard } from "./acp-card-close.service.ts";
import { watchInboxResult } from "./acp-inbox-cancel.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { withPromptSent } from "./acp-prompt-reads.policy.ts";
import { noteOwnPrompt } from "./acp-read-table.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { watchFinish } from "./acp-steer-read.service.ts";
import { timerOf } from "./acp-timer.service.ts";
import { turnAnswer } from "./acp-turn-end.service.ts";
import { sendUserPrompt } from "./acp-turn-prompt.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";
import type { QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * A person's turn that failed because `agy`'s backend dropped a call of it: `agy` is asked, after a wait, to go on
 * with it, in the same conversation and the same Desktop turn. `agy` tries a call again by itself for minutes before
 * it gives the turn up. One that gave up before it was given the turn's message, as in a turn it began itself, is
 * given that message then.
 */

/** Six waits total 126 seconds, enough for a two-minute routing outage even when failures are immediate. */
const FIRST_DELAY_MS = 2000;
const MAX_DELAY_MS = 64_000;
const MULTIPLIER = 2;
const CANCELLED: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };

type Turn = NonNullable<AcpSessionState["promptStop"]>;

/** The turn's own message, with those given in its prompt after it. */
interface Opener {
  readonly entry: QueuedUserAction;
  readonly joined: readonly QueuedUserAction[];
  /** The answer to the prompt it was last sent in. */
  readonly answered: Promise<AgentAnswer>;
}

interface TurnEnd {
  readonly answer: AgentAnswer;
  readonly opener: Opener;
}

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

/** The turn is still open on the `agy` that held it, which can be asked to go on. */
function isStillOpen(state: AcpSessionState, live: LiveSession): boolean {
  return state.live === live && state.pendingDeadConnection === undefined && state.isTurnRunning;
}

/**
 * No card waits on the person and no call on its answer: `agy` is never asked to go on past one, as it may make the
 * call again. Asked once the wait is over, not before: what `agy`'s transcript said as it exited, as that a command
 * went to the background, can reach the turn after the failure did.
 */
function isSettled(state: AcpSessionState, live: LiveSession): boolean {
  return (
    !hasBlockingCard(state) && state.steer.openForegroundTools.size === 0 && !live.drawer.hasUnansweredTools()
  );
}

/** What `agy` says next is a message of its own, and what it said before is no part of the turn's reply. */
function startReply(state: AcpSessionState, live: LiveSession): void {
  live.drawer.flushOpenMessage("pause_turn");
  state.interaction.restartReply(live.connection, "");
  state.hookState.lastAssistantText = "";
}

/**
 * The turn's message is in the conversation, so only a private continuation goes to `agy`. Its read is known by an
 * identity of its own, so that it is taken for no message's.
 */
function sendContinuation(
  state: AcpSessionState,
  live: LiveSession,
): { readonly uuid: string; readonly answer: Promise<AgentAnswer> } {
  const blocks = [{ type: "text", text: forms.continuation }];
  const isPlan = state.permissionMode === "plan";
  const uuid = state.deps.uuid();
  noteOwnPrompt(state.steer, blocks, { isPlanMode: isPlan });
  state.steer.reads = withPromptSent(state.steer.reads, uuid, blocks, { isPlanMode: isPlan });
  return { uuid, answer: live.connection.prompt({ blocks, context: [], isPlan }) };
}

/** The Desktop turn, drawer, input receipts, tool results and Stop owner stay as they are. */
async function goOn(state: AcpSessionState, live: LiveSession, opener: Opener): Promise<TurnEnd> {
  const isUngiven = (await opener.answered).isUngiven === true;
  state.wakeup?.beforeUserTurn();
  startReply(state, live);
  let sent: ReturnType<typeof sendContinuation>;
  let next = opener;
  if (isUngiven) {
    sent = {
      uuid: opener.entry.uuid,
      answer: sendUserPrompt(state, live, opener.entry, opener.joined),
    };
    next = { ...opener, answered: sent.answer };
    const pending = state.steer.inboxPrompts.get(sent.uuid);
    if (pending !== undefined) {
      watchInboxResult(state, pending, { live, answered: sent.answer });
    }
  } else {
    sent = sendContinuation(state, live);
  }
  const { uuid, answer } = sent;
  const active = { uuid, answer, isAnswered: false, previous: undefined };
  state.steer.activePrompt = active;
  state.steer.unreadPrompts = [uuid];
  state.steer.replied = Promise.withResolvers<void>();
  watchFinish(state, active);
  // A message sent during the wait joins the turn now, as one waiting when a turn begins does.
  steerQueuedUser(state);
  return { answer: await turnAnswer(state), opener: next };
}

/** How the turn ends: as `dropped` did, or as the call `agy` was asked to make again does. */
async function recoverBackendDrop(
  state: AcpSessionState,
  live: LiveSession,
  dropped: TurnEnd,
  delay: number = FIRST_DELAY_MS,
): Promise<TurnEnd> {
  const { answer, opener } = dropped;
  const turn = state.promptStop;
  if (turn === undefined || answer.kind !== "refused" || !isBackendDrop(answer)) {
    return dropped;
  }
  if (turn.isStopped) {
    return { answer: CANCELLED, opener };
  }
  if (state.isClosed || delay > MAX_DELAY_MS || !isStillOpen(state, live)) {
    return dropped;
  }
  const reason = answer.message;
  state.deps.log(
    `seatd-pipe: agy's backend dropped the turn (${reason}); asking agy to go on in ${delay} ms`,
  );
  await waitForRetry(state, turn, { delay, reason });
  if (turn.isStopped) {
    return { answer: CANCELLED, opener };
  }
  if (state.isClosed || !(isStillOpen(state, live) && isSettled(state, live))) {
    return dropped;
  }
  return await recoverBackendDrop(state, live, await goOn(state, live, opener), delay * MULTIPLIER);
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
