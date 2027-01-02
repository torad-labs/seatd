import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { type TurnEvent, turnPhaseAfter, turnPhaseOf } from "./acp-turn.machine.ts";

/*
 * The one writer of the Desktop turn's phase (`isTurnRunning`, `isFinalizingTurn`): every move goes through the table
 * in `acp-turn.machine.ts`, so the two flags always spell one phase and no caller sets a phase of its own. The ast-grep
 * rule `turn-phase-moved-by-its-owner` refuses a write anywhere else.
 */

interface TurnPhaseFlags {
  isTurnRunning: boolean;
  isFinalizingTurn: boolean;
}

/** Moves the session's turn by `event`. */
function moveTurn(state: AcpSessionState, event: TurnEvent): void {
  const next = turnPhaseAfter(turnPhaseOf(state), event);
  const flags: TurnPhaseFlags = state;
  flags.isTurnRunning = next === "running";
  flags.isFinalizingTurn = next === "finalizing";
}

export { moveTurn };
