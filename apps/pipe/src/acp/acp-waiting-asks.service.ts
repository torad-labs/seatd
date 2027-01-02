import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import type { WaitingAsk } from "./acp-session-state.types.ts";

/*
 * What `agy` asks while a turn's end is being written. What it said just before is held until Desktop was told the turn
 * ended (`drainPostTurnEvents`), so the question waits with it, in the order `agy` sent them: drawn at once, its card
 * would stand before the words that lead to it. `agy` waits for an answer, so a question held here leaves in one of two
 * ways only: it is asked, or `agy` is told that nobody will answer it. One that comes after a Stop, sent before `agy`
 * read the cancel, is refused at once, as every card open at the Stop was.
 */

/** What `agy` reads as the result of a call nobody will be asked about any more. */
const UNANSWERED = "The turn ended before the user answered, so this was not run.";

/** Whether the person stopped the turn that is open, or whose end is being written. */
function isTurnStopped(state: AcpSessionState): boolean {
  return state.promptStop?.isStopped === true && (state.isTurnRunning || state.isFinalizingTurn);
}

/** Holds the question when a turn is ending, and refuses it after a Stop. False when it is to be asked now. */
function holdAsk(state: AcpSessionState, ask: WaitingAsk): boolean {
  if (isTurnStopped(state)) {
    ask.refuse();
    return true;
  }
  if (!state.isFinalizingTurn || state.wakeup === undefined) {
    return false;
  }
  state.waitingAsks.add(ask);
  state.wakeup.onAgentAsk(ask);
  return true;
}

/** Asks a question held until now, unless it was refused meanwhile. */
function askHeld(state: AcpSessionState, ask: WaitingAsk): void {
  if (state.waitingAsks.delete(ask)) {
    ask.ask();
  }
}

/** Asks every question still held: the turn is over, whatever became of what `agy` said beside them. */
function askAllHeld(state: AcpSessionState): void {
  for (const ask of [...state.waitingAsks]) {
    askHeld(state, ask);
  }
}

/** Tells `agy` nobody will answer what it asked: every question held, or the one it withdrew itself. */
function refuseHeld(state: AcpSessionState, isRefused: (ask: WaitingAsk) => boolean = () => true): boolean {
  const refused = [...state.waitingAsks].filter(isRefused);
  for (const ask of refused) {
    state.waitingAsks.delete(ask);
    ask.refuse();
  }
  return refused.length > 0;
}

export { askAllHeld, askHeld, holdAsk, isTurnStopped, refuseHeld, UNANSWERED };
