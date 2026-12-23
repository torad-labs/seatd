import type { AcpConnection, JsonValue } from "./acp.types.ts";
import type { CancelledBy } from "./acp-card-decision.policy.ts";
import { withdrawCard } from "./acp-card-settle.service.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { notificationFrame } from "./acp-notifications.policy.ts";
import { resetAcpMcp } from "./acp-session-bridge.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { refuseHeld } from "./acp-waiting-asks.service.ts";

/*
 * Stopping and detaching an `agy` turn or dead process: cancels open Desktop permission questions and elicitations,
 * sends `session/cancel` for interrupts, and cleans up every live-process cache (relayed listings, wakeup handle,
 * roster, bridge sessions, and transcript flush) when detaching a dead or hung `agy`.
 */

/**
 * Withdraws every open card, as the turn ended or `agy` was let go; a switch to dontAsk withdraws every card but the
 * questions, which ask the person something no mode answers for them.
 */
function dropPendingPermissions(state: AcpSessionState, isModeChange = false): void {
  let by: CancelledBy = "turn-ended";
  if (isModeChange) {
    by = "dont-ask";
  }
  for (const [questionId, pending] of [...state.pendingPermissions.entries()]) {
    if (!isModeChange || pending.kind !== "elicitation") {
      withdrawCard(state, questionId, by);
    }
  }
  // What waits to be asked is asked under the new mode, or refused with the cards.
  if (!isModeChange) {
    refuseHeld(state);
  }
  // A mode change is inside the turn, whose calls stay closed; a turn's end leaves no card and no call.
  if (isModeChange) {
    state.approvedSessionPlaces.drop();
  } else {
    state.approvedSessionPlaces.clear();
  }
}

/**
 * `agy` withdrew its own request `requestId` (`$/cancel_request`): the card it opened closes for Desktop too, and `agy`
 * is answered with the cancellation ACP asks for. A request with no card open is already answered: nothing changes.
 */
function withdrawAgentRequest(state: AcpSessionState, requestId: JsonValue): void {
  if (refuseHeld(state, (ask) => ask.requestId === requestId)) {
    return;
  }
  for (const [questionId, pending] of state.pendingPermissions.entries()) {
    const isAgents = pending.kind === "permission" || pending.kind === "elicitation";
    if (isAgents && pending.agyRequestId === requestId) {
      withdrawCard(state, questionId, "withdrawn");
      tellSessionState(state);
      return;
    }
  }
}

/** Drops every card and tells Desktop the state that leaves, while the session can still tell it. */
function dropCards(state: AcpSessionState, isModeChange = false): void {
  const hasCards = state.pendingPermissions.size > 0;
  dropPendingPermissions(state, isModeChange);
  if (hasCards && !state.isClosed) {
    tellSessionState(state);
  }
}

/**
 * Stops the running turn or held background prompt, disarms reply-end, cancels `agy`, notes the Stop for the turn's
 * prompt, and resets wakeup state.
 */
function interruptAcpTurn(state: AcpSessionState): void {
  dropCards(state);
  state.steer.replied = undefined;
  if (!state.isTurnRunning && state.steer.heldPrompt !== undefined) {
    const cancelling = state.steer.heldPrompt.answer;
    state.steer.cancellingPrompt = cancelling;
    const clear = (): void => {
      if (state.steer.cancellingPrompt === cancelling) {
        state.steer.cancellingPrompt = undefined;
      }
    };
    void cancelling.then(clear, clear);
  }
  // Kept for when no `agy` holds the prompt to hear the cancel: one lost, or one opened to be given it again.
  if (state.promptStop !== undefined) {
    state.promptStop.isStopped = true;
    state.promptStop.endBackoff?.();
  }
  state.live?.connection.notify("session/cancel", { sessionId: state.live.acpSessionId });
  state.wakeup?.onInterrupt();
}

function runDetachStep(log: (line: string) => void, label: string, step: () => void): void {
  try {
    step();
  } catch (error: unknown) {
    log(`seatd-pipe: detach step (${label}) failed: ${describeError(error)}`);
  }
}

/** Clears every live-session cache, closes the drawer and connection, and forgets `live`. */
function detachLiveSession(state: AcpSessionState, live: NonNullable<AcpSessionState["live"]>): void {
  const { log } = state.deps;
  runDetachStep(log, "drop cards", (): void => dropCards(state));
  // Wakeup detach first: `closeSelfTurn` needs `state.live` set to emit the final result, idle and cursor.
  runDetachStep(log, "detach wakeup", (): void => state.wakeup?.detachLive?.());
  state.live = undefined;
  state.promptStop?.endBackoff?.();
  state.interaction.release(live.connection);
  state.steer.heldPrompt = undefined;
  state.steer.cancellingPrompt = undefined;
  state.commands = [];
  state.isRosterSettled = false;
  state.rosterSettled.resolve();
  state.rosterSettled = Promise.withResolvers<void>();
  runDetachStep(log, "reset MCP", (): void => resetAcpMcp(state));
  runDetachStep(log, "drawer close", (): void => live.drawer.close());
  runDetachStep(log, "flush transcript", (): void => {
    const flushed = live.drawer.flushTranscript().catch((error: unknown): void => {
      log(`seatd-pipe: could not flush transcript while detaching dead agy: ${describeError(error)}`);
    });
    state.pendingTranscriptFlush = state.pendingTranscriptFlush.then(() => flushed);
    trackImmediate(state, flushed);
  });
  runDetachStep(log, "close live agy", (): void => live.connection.close());
}

/**
 * Drops an `agy` that was adopted by an open which then threw: closes its connection and drawer and clears every
 * live-session cache without claiming it closed unexpectedly, so the caller's error and the session's state agree.
 */
function abandonOpenedAcpSession(state: AcpSessionState, live: NonNullable<AcpSessionState["live"]>): void {
  if (state.live === live) {
    detachLiveSession(state, live);
    return;
  }
  state.interaction.retire(live.connection);
  runDetachStep(state.deps.log, "close live agy", (): void => live.connection.close());
}

/**
 * Lets go of an `agy`: refuses its open permission questions and MCP calls, resets live state and forgets it; at once,
 * or with `isTurnKept` when the open turn has its result.
 */
function detachAcpSession(state: AcpSessionState, connection: AcpConnection, isTurnKept: boolean): void {
  const { live } = state;
  if (state.isClosed || live?.connection !== connection || state.pendingDeadConnection === connection) {
    return;
  }
  // Desktop is told immediately. Only teardown waits for the prompt's result.
  state.deps.writeLine(
    notificationFrame(live.sessionId, state.deps.uuid(), {
      subtype: "informational",
      level: "warning",
      content: "The connection to the agent closed unexpectedly.",
    }),
  );
  if (isTurnKept) {
    state.pendingDeadConnection = connection;
    state.steer.replied = undefined;
    state.steer.nextOutput?.resolve();
    state.promptStop?.endBackoff?.();
    // Nobody waits for the answers any more, and Desktop would read a question from an `agy` that is gone.
    refuseHeld(state);
    return;
  }
  releaseDeadSession(state, live);
}

/**
 * Lets go of a dead `agy`. EOF can win the race with the prompt answer. An open turn keeps its watcher through
 * beforeTurnEnd, so a buffered read or cancelled planner is seen before retirement. The channel's end has answered its
 * prompt.
 */
function detachDeadAcpSession(state: AcpSessionState, connection: AcpConnection): void {
  detachAcpSession(state, connection, state.isTurnRunning || state.isFinalizingTurn);
}

/**
 * Closes an `agy` that refused the permission mode the person chose. It still runs, so a turn begun on it is cut off
 * here: kept as a dead one's is, that turn would go on to its end in the mode the person left.
 */
function closeRefusingAcpSession(state: AcpSessionState, connection: AcpConnection): void {
  detachAcpSession(state, connection, state.isFinalizingTurn);
}

function releaseDeadSession(state: AcpSessionState, live: NonNullable<AcpSessionState["live"]>): void {
  const lastWords = live.connection.lastWords().trim();
  if (lastWords.length > 0) {
    state.unusableReason = lastWords;
  }
  detachLiveSession(state, live);
  // The turn `agy` began itself ended with it, and that turn held the launcher's drain: the action runner runs again,
  // so a drain with nothing left before it is answered now, not when the session closes.
  state.kickActions();
}

/** Waits for the result and any deferred detachment, never for the next turn. */
function waitForFinalization(state: AcpSessionState): Promise<void> {
  state.finalizationDone ??= Promise.withResolvers<void>();
  return state.finalizationDone.promise;
}

/** Detaches any dead `agy` connection whose exit arrived while the user turn was finalizing asynchronously. */
function flushPendingDeadAcpSession(state: AcpSessionState): void {
  const dead = state.pendingDeadConnection;
  state.pendingDeadConnection = undefined;
  const done = state.finalizationDone;
  state.finalizationDone = undefined;
  try {
    const { live } = state;
    if (!state.isClosed && live !== undefined && live.connection === dead) {
      releaseDeadSession(state, live);
    }
  } finally {
    done?.resolve();
  }
}

export {
  abandonOpenedAcpSession,
  closeRefusingAcpSession,
  detachDeadAcpSession,
  dropCards,
  dropPendingPermissions,
  flushPendingDeadAcpSession,
  interruptAcpTurn,
  waitForFinalization,
  withdrawAgentRequest,
};
