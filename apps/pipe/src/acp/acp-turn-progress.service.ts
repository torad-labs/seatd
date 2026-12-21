import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isPromptHeld } from "./acp-turn-end.service.ts";

/*
 * Whether a turn is in progress: the one definition that a Stop (`acp-stop-unsent.service.ts`), Send now's phase
 * (`acp-send-now.policy.ts`) and a message sent at priority "now" read, so they cannot disagree about it. The
 * `turn-in-progress-from-one-place` rule refuses another. What Desktop is shown as running
 * (`acp-desktop-state.service.ts`) is the narrower part of it named here, so the two differ only by what is written
 * below.
 */

/** Desktop's turn, or one `agy` began itself: what Desktop is shown as running. */
function isShownRunning(state: AcpSessionState): boolean {
  // Answering a card while the result is pending must not tell Desktop the open turn is idle.
  const owesResult = state.isFinalizingTurn && state.dispatching?.phase === "given";
  return state.isTurnRunning || owesResult || state.wakeup?.isSelfTurnActive() === true;
}

/**
 * Desktop's turn, one `agy` began itself, a prompt `agy` still holds, or the message the runner gave `agy` until
 * Desktop has its result: ending it, or giving it again to an `agy` opened in place of one that was lost holding it.
 */
function isTurnInProgress(state: AcpSessionState): boolean {
  return isShownRunning(state) || isPromptHeld(state) || state.dispatching?.phase === "given";
}

export { isShownRunning, isTurnInProgress };
