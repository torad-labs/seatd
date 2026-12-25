import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexLineState } from "./codex.types.ts";
import { noteAgentTurn, releaseCommands } from "./codex-background.service.ts";
import { sendOwedStop } from "./codex-interrupt.service.ts";
import type { LiveLine } from "./codex-live-line.service.ts";
import type { StartedTurn } from "./codex-running-turn.policy.ts";
import { endAgentSteps } from "./codex-stop-step.service.ts";
import { completeNamedTurn, markTurnStarted, startedAgentTurnOf } from "./codex-turn-completion.service.ts";
import { turnOutcomeOf } from "./codex-turn-outcomes.policy.ts";

/* What Codex says of its turns, the session's own and each subagent's: one started, and one is over. */

/** The subagent the line is of, if any, started `turn`, or its turn is over. */
function readAgentTurn(state: CodexLineState, line: LiveLine, turn: StartedTurn | undefined): void {
  if (line.agent === undefined) {
    return;
  }
  noteAgentTurn(line.live, line.agent, turn);
  if (turn === undefined) {
    endAgentSteps(state, line.live, line.agent);
  }
  // A restart may wait for the subagent, or have to ask about it (`codex-restart.service.ts`).
  state.wake();
}

/** Codex started the turn it names: a stop owed to it is sent now, on the Codex that runs it. */
function startNamedTurn(state: CodexLineState, line: LiveLine): void {
  const turnId = stringField(recordField(line.params, "turn"), "id");
  if (turnId === undefined) {
    state.deps.log("seatd-pipe --codex: ignoring a turn start that names no turn");
    return;
  }
  readAgentTurn(state, line, startedAgentTurnOf(turnId));
  markTurnStarted(state, turnId);
  sendOwedStop(state, line.live);
}

function endNamedTurn(state: CodexLineState, line: LiveLine): void {
  const { turnId, outcome } = turnOutcomeOf(line.params);
  if (turnId === undefined) {
    state.deps.log("seatd-pipe --codex: ignoring a turn completion that names no turn");
    return;
  }
  readAgentTurn(state, line, undefined);
  if (state.activeTurnId?.value === turnId) {
    releaseCommands(state, line.live);
  }
  completeNamedTurn(state, turnId, outcome);
}

export { endNamedTurn, startNamedTurn };
