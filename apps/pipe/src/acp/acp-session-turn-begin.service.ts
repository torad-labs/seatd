import type { AcpAnswer } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { markWaitingEnqueued } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { compactsBeforeAnswering } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { writeTurnSessionState } from "./acp-session-turn-finish.service.ts";
import { beginSteerableTurn, steerQueuedUser } from "./acp-turn-steer.service.ts";

/* The start of a person's or a peer's turn, once `agy` has been given its prompt. */

function beginPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  prompt: { readonly answered: Promise<AcpAnswer>; readonly uuid: string },
): void {
  state.isTurnRunning = true;
  state.hasTurnDrawnOutput = false;
  // The same message given again to an `agy` opened in place of a lost one is the same turn, its steers kept.
  if (state.promptStop?.uuid !== prompt.uuid) {
    const steersFrom = state.steer.steerCount;
    state.promptStop = { uuid: prompt.uuid, isStopped: false, steersFrom, steersUntil: undefined };
  }
  writeTurnSessionState(state, live, "running");
  live.drawer.beginTurn({ model: state.currentModel, isSilent: false });
  if (compactsBeforeAnswering(state)) {
    live.drawer.showCompacting();
  }
  beginSteerableTurn(state, prompt.answered, prompt.uuid);
  markWaitingEnqueued(state, live);
  steerQueuedUser(state, { isFreshOnly: true });
  // Save the prompt's place now; output appended after this cursor can still appear in a later delta.
  void state.deps.sessionMap
    ?.write(live.sessionId, {
      agySessionId: live.acpSessionId,
      lastSyncedUuid: live.drawer.parentUuid,
    })
    .catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: session map write failed: ${describeError(error)}`);
    });
}

export { beginPromptTurn };
