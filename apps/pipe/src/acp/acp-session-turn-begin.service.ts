import type { AcpAnswer } from "./acp.types.ts";
import { tellCommandLifecycle } from "./acp-command-lifecycle.service.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { isHeldByHooks } from "./acp-hook-admission.policy.ts";
import { markWaitingEnqueued } from "./acp-inbox-steer.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { reviseQueued } from "./acp-scheduler.service.ts";
import { compactsBeforeAnswering } from "./acp-session-context.service.ts";
import { writeSessionCursor } from "./acp-session-cursor.service.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import { beginSteerableTurn, steerQueuedUser } from "./acp-turn-steer.service.ts";

/* The start of a person's or a peer's turn, once `agy` has been given its prompt. */

/**
 * Takes the stop a message sent now while message `uuid` was on its way to `agy` owes that message's turn as it
 * starts: one Send now moved ahead of it (`stopsFor`), still waiting, and admitted or owed the stop at the start
 * whatever holds it (`isAtStart`). Taken, the stop is spent, so the message's admission later stops nothing again. One
 * already given went first, and owes nothing.
 */
function takeStopOwedAtStart(state: AcpSessionState, uuid: string): boolean {
  const work = state.dispatching?.entry;
  if (work?.uuid !== uuid) {
    return false;
  }
  const owing = state.queuedActions.find(
    (action) =>
      action.kind === "user" &&
      action.stopsFor?.work === work &&
      (action.stopsFor.isAtStart === true || !isHeldByHooks(state.hookState, action.line)),
  );
  if (owing?.kind !== "user") {
    return false;
  }
  return reviseQueued(state, owing, { ...owing, stopsFor: undefined });
}

function beginPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  prompt: { readonly answered: Promise<AcpAnswer>; readonly uuid: string; readonly isResent: boolean },
): void {
  moveTurn(state, "began");
  // An unread opener given back without a result continues the same Desktop turn.
  const previous = state.promptStop;
  const isGivenBack = state.dispatching?.entry.isHeldByAgy === true && previous?.uuid === prompt.uuid;
  // What Desktop was shown of that turn stays shown: an `agy` lost now is not silently given the message again.
  if (!isGivenBack) {
    state.hasTurnDrawnOutput = false;
  }
  // A message given again to an `agy` opened in place of a lost one (`reviveAndResendPrompt`) is the same turn: its
  // Stop and the steers it already had are kept. Any other is a turn of its own.
  if (!prompt.isResent) {
    let steersFrom = state.steer.steerCount;
    if (isGivenBack) {
      ({ steersFrom } = previous);
    }
    state.promptStop = {
      uuid: prompt.uuid,
      isStopped: false,
      shownDrop: "",
      steersFrom,
      steersUntil: undefined,
    };
  }
  tellSessionState(state, live);
  const work = state.dispatching?.entry;
  if (!prompt.isResent && work?.uuid === prompt.uuid) {
    tellCommandLifecycle(state, { entry: work, lifecycle: "started", live });
  }
  state.interaction.openTurn(live.connection, prompt.uuid);
  live.drawer.beginTurn({ model: state.currentModel, isSilent: false });
  if (compactsBeforeAnswering(state)) {
    live.drawer.showCompacting();
  }
  beginSteerableTurn(state, prompt.answered, prompt.uuid);
  if (!prompt.isResent && takeStopOwedAtStart(state, prompt.uuid)) {
    interruptAcpTurn(state);
  }
  markWaitingEnqueued(state, live);
  steerQueuedUser(state, { isFreshOnly: true });
  // Save the prompt's place now; output appended after this cursor can still appear in a later delta.
  writeSessionCursor(state, live);
}

export { beginPromptTurn };
