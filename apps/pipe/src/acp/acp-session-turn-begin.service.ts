import type { AcpAnswer } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { isHeldByHooks } from "./acp-hook-admission.policy.ts";
import { markWaitingEnqueued } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { compactsBeforeAnswering } from "./acp-session-context.service.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { writeTurnSessionState } from "./acp-session-turn-finish.service.ts";
import { beginSteerableTurn, steerQueuedUser } from "./acp-turn-steer.service.ts";

/* The start of a person's or a peer's turn, once `agy` has been given its prompt. */

/**
 * Whether a message sent now while message `uuid` was on its way to `agy` owes its turn a stop as it starts: one
 * Send now moved ahead of it (`stopsFor`), admitted and still waiting. One already given went first, and owes nothing.
 */
function isStopOwedAtStart(state: AcpSessionState, uuid: string): boolean {
  const work = state.dispatching?.entry;
  if (work?.uuid !== uuid) {
    return false;
  }
  return state.queuedActions.some(
    (action) =>
      action.kind === "user" &&
      action.stopsFor?.work === work &&
      !isHeldByHooks(state.hookState, action.line),
  );
}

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
  writeTurnSessionState(state, live, "running");
  live.drawer.beginTurn({ model: state.currentModel, isSilent: false });
  if (compactsBeforeAnswering(state)) {
    live.drawer.showCompacting();
  }
  beginSteerableTurn(state, prompt.answered, prompt.uuid);
  if (!prompt.isResent && isStopOwedAtStart(state, prompt.uuid)) {
    interruptAcpTurn(state);
  }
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
