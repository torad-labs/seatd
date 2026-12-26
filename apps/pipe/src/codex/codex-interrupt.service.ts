import { describeError } from "../acp/acp-error.policy.ts";
import type { CodexLineState, CodexState, LiveCodex } from "./codex.types.ts";
import { withdrawTurnAsks } from "./codex-asks.service.ts";
import type { StartedTurn } from "./codex-running-turn.policy.ts";
import { noteStopRefused } from "./codex-turn-completion.service.ts";

/*
 * Stopping the turn Codex runs. Codex takes `turn/interrupt` only for a turn it has said `turn/started` for, which comes
 * after `turn/start`'s answer (130-260 ms later on a thread's first turn with codex-cli 0.170.0); before that it refuses
 * with "no active turn to interrupt" and the turn runs to its own end. So a stop is asked for (the person's Stop, a
 * signal, or a Send now on the running message's turn) and owed to the running turn, and it is sent once, when the
 * turn is started and a stop is owed, whichever comes second: on Codex's `turn/started`, on `turn/start`'s answer when
 * `turn/started` came first, or at once when the turn already started. Nothing waits or retries: Codex's own event
 * sends it. `interruptStartedTurn` is the one place `turn/interrupt` is sent (ast-grep rule
 * codex-interrupts-a-started-turn), and it takes a `StartedTurn`, which only Codex's `turn/started` makes
 * (codex-turn-completion.service.ts).
 *
 * `turn/interrupt` stops the turn of the one thread it names, so a subagent goes on when the session's turn is stopped.
 *
 * What happens to a stop owed to a turn Codex has named but not started:
 * - Codex says `turn/started`: the stop is sent, and the turn ends when Codex ends it, cancelled once it says so.
 * - The turn ends first (Codex completes or fails it without starting it): there is nothing to stop, and the owed stop
 *   ends with the turn (`endActiveTurn`). Desktop is told the turn's end as Codex gave it, its error included.
 * - Codex dies first: the turn ends failed with Codex's exit as its reason (`endTurnAsLost`), and the owed stop with it.
 * - A Send now's stop is withdrawn with its message (`codex-stop.service.ts`); a Stop is not withdrawn.
 * - Codex stays alive and never says `turn/started`: the stop stays owed and the turn runs on, as before this rule,
 *   when the one stop sent early was refused and changed nothing.
 *
 * Once sent, Codex refuses a stop only for a turn it is no longer running (codex-cli 0.170.0 refuses one for a turn
 * already ended): the turn ended between `turn/started` and the stop, whichever of the refusal and Codex's
 * `turn/completed` reaches the session first. The refusal is kept with the turn, and the turn's end is what
 * `turn/completed` says: completed, failed with Codex's reason, or stopped; the refusal is the reason only for a turn
 * whose end says it did not complete and gives no reason of its own (`codex-turn-outcomes.policy.ts`).
 */

/**
 * Sends `turn/interrupt` for `turn` of the thread `threadId`, which Codex has started, to the Codex `live` that runs it.
 * Resolves why the turn was not stopped, or nothing once it was.
 */
async function interruptStartedTurn(
  state: CodexLineState,
  live: LiveCodex,
  { threadId, turn }: { readonly threadId: string; readonly turn: StartedTurn },
): Promise<string | undefined> {
  const turnId = turn.id;
  const answer = await live.connection.request("turn/interrupt", { threadId, turnId });
  if (answer.kind === "result") {
    return undefined;
  }
  let why = "codex ended before it answered";
  if (answer.kind === "refused") {
    why = `codex refused to stop the turn (${answer.code}): ${answer.message}`;
    noteStopRefused(state, turn, why);
  }
  if (!state.isClosed) {
    state.deps.log(`seatd-pipe --codex: turn/interrupt for ${turnId}: ${why}`);
  }
  return why;
}

/**
 * Stops the turn the subagent `threadId` works in, and no other. Resolves why it was not stopped. One already being
 * stopped is stopped once, for whoever asks.
 */
async function stopAgentTurn(
  state: CodexLineState,
  live: LiveCodex,
  threadId: string,
): Promise<string | undefined> {
  const agent = live.agents.get(threadId);
  if (agent?.turn === undefined) {
    return undefined;
  }
  agent.stopping ??= interruptStartedTurn(state, live, { threadId, turn: agent.turn }).finally(() => {
    agent.stopping = undefined;
  });
  return await agent.stopping;
}

/** Stops every subagent that works, each in its own thread, and waits until Codex has answered for all of them. */
async function stopAgents(state: CodexLineState, live: LiveCodex): Promise<void> {
  await Promise.all([...live.agents.keys()].map((threadId) => stopAgentTurn(state, live, threadId)));
}

/**
 * Sends the stop the running turn is owed, once Codex has started it: one a Stop or a signal asked for, or one a
 * waiting message sent now owes the person's turn. A stop owed to a turn not yet started stays owed.
 */
function sendOwedStop(state: CodexLineState, live: LiveCodex): void {
  const turn = state.activeTurnStarted;
  const { inFlight } = state;
  const isSentNowOwed = inFlight?.stage === "turn" && inFlight.sentNowAhead.size > 0;
  if (turn === undefined || !(state.isInterruptAsked || isSentNowOwed)) {
    return;
  }
  state.isInterruptAsked = false;
  if (isSentNowOwed) {
    inFlight?.sentNowAhead.clear();
  }
  interruptStartedTurn(state, live, { threadId: live.threadId, turn }).catch((error: unknown) => {
    state.deps.log(`seatd-pipe --codex: turn/interrupt request failed: ${describeError(error)}`);
  });
}

/** The person's Stop, or a signal, on the turn Codex runs: its open questions are declined and the turn is stopped. */
function stopRunningTurn(state: CodexState): void {
  const { live } = state;
  withdrawTurnAsks(state);
  if (live === undefined || state.activeTurnDone === undefined) {
    return;
  }
  state.isInterruptAsked = true;
  sendOwedStop(state, live);
}

/** A waiting message sent now owes the person's running turn a stop: its open questions are declined and it is sent. */
function stopForSentNow(state: CodexState): void {
  const { live } = state;
  withdrawTurnAsks(state);
  if (live !== undefined) {
    sendOwedStop(state, live);
  }
}

export { sendOwedStop, stopAgents, stopAgentTurn, stopForSentNow, stopRunningTurn };
