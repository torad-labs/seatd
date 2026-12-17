import type { AcpAnswer } from "./acp.types.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { markWaitingEnqueued } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { compactsBeforeAnswering } from "./acp-session-context.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { beginSteerableTurn, steerQueuedUser } from "./acp-turn-steer.service.ts";

/* The start of a person's or a peer's turn, once `agy` has been given its prompt. */

function beginPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  prompt: { readonly answered: Promise<AcpAnswer>; readonly uuid: string; readonly isResent: boolean },
): void {
  state.isTurnRunning = true;
  state.hasTurnDrawnOutput = false;
  // A message given again to an `agy` opened in place of a lost one (`reviveAndResendPrompt`) is the same turn: its
  // Stop and the steers it already had are kept. Any other is a turn of its own.
  if (!prompt.isResent) {
    const steersFrom = state.steer.steerCount;
    state.promptStop = { uuid: prompt.uuid, isStopped: false, steersFrom, steersUntil: undefined };
  }
  tellSessionState(state, live);
  live.drawer.beginTurn({ model: state.currentModel, isSilent: false });
  // What `agy` said on its own while no turn was open is drawn first, inside this turn (`acp-wakeup-held-acp`).
  state.wakeup?.onUserTurnBegun();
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
