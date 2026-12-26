import { recordField, stringField } from "../acp/acp-json.policy.ts";
import type { CodexLineState } from "./codex.types.ts";
import { noteAgentTurn, releaseCommands } from "./codex-background.service.ts";
import { sendOwedStop } from "./codex-interrupt.service.ts";
import type { LiveLine } from "./codex-live-line.service.ts";
import { endTurnSteps } from "./codex-stop-step.service.ts";
import { completeNamedTurn, markTurnStarted, startedAgentTurnOf } from "./codex-turn-completion.service.ts";
import { turnEndOf, turnOutcomeOf } from "./codex-turn-outcomes.policy.ts";

/* What Codex says of its turns, the session's own and each subagent's: one started, and one is over. */

/** Codex started the turn it names: a stop owed to it is sent now, on the Codex that runs it. */
function startNamedTurn(state: CodexLineState, line: LiveLine): void {
  const turnId = stringField(recordField(line.params, "turn"), "id");
  if (turnId === undefined) {
    state.deps.log("seatd-pipe --codex: ignoring a turn start that names no turn");
    return;
  }
  if (line.agent !== undefined) {
    noteAgentTurn(line.live, line.agent, startedAgentTurnOf(turnId));
    // A restart may have to ask about the subagent (`codex-restart.service.ts`).
    state.wake();
  }
  markTurnStarted(state, turnId);
  sendOwedStop(state, line.live);
}

function endNamedTurn(state: CodexLineState, line: LiveLine): void {
  const { turnId, outcome } = turnOutcomeOf(line.params);
  if (turnId === undefined) {
    state.deps.log("seatd-pipe --codex: ignoring a turn completion that names no turn");
    return;
  }
  if (line.agent !== undefined) {
    noteAgentTurn(line.live, line.agent, undefined);
    const isStopped = turnEndOf(outcome).stopReason === "cancelled";
    endTurnSteps(state, line.live, { agent: line.agent, isStopped });
    // A restart may wait for the subagent (`codex-restart.service.ts`).
    state.wake();
  }
  if (state.activeTurnId?.value === turnId) {
    releaseCommands(state, line.live);
  }
  completeNamedTurn(state, turnId, outcome);
}

export { endNamedTurn, startNamedTurn };
