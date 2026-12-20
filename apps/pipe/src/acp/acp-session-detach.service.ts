import type { AcpConnection, JsonValue } from "./acp.types.ts";
import { closeCard } from "./acp-card-close.service.ts";
import { permissionOutcomeOf } from "./acp-control.policy.ts";
import { controlCancelRequest } from "./acp-control-frames.policy.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { settleElicitationCard } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { notificationFrame } from "./acp-notifications.policy.ts";
import { resetAcpMcp } from "./acp-session-bridge.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";

/*
 * Stopping and detaching an `agy` turn or dead process: cancels open Desktop permission questions and elicitations,
 * sends `session/cancel` for interrupts, and cleans up every live-process cache (relayed listings, wakeup handle,
 * roster, bridge sessions, and transcript flush) when detaching a dead or hung `agy`.
 */

/** One pending question, answered as cancelled: the card (if any) closed, the agent told, the caller settled. */
function cancelPendingPermission(
  state: AcpSessionState,
  pending: PendingPermission,
  isModeChange: boolean,
): void {
  if (pending.kind === "elicitation") {
    settleElicitationCard(state.live, pending, "Cancelled.");
    state.live?.connection.respond(pending.agyRequestId, { action: "cancel" });
    return;
  }
  if (pending.kind === "place" || pending.kind === "change") {
    let reason = "Session approval cancelled: the turn ended or was interrupted.";
    if (isModeChange) {
      reason = "Session approval cancelled: Desktop switched to dontAsk.";
    }
    pending.resolve(reason);
    return;
  }
  // The card is withdrawn, and `agy` is told so: it was never told it may run the call.
  state.live?.drawer.noteLeaveRefused(pending.toolUseId);
  state.live?.connection.respond(pending.agyRequestId, permissionOutcomeOf(undefined));
}

/** Closes the card `questionId` as cancelled, `agy` or the waiting caller told so, and tells Desktop to drop it. */
function cancelCard(state: AcpSessionState, questionId: string, isModeChange: boolean): void {
  const pending = closeCard(state, questionId);
  if (pending !== undefined) {
    cancelPendingPermission(state, pending, isModeChange);
    state.deps.writeLine(controlCancelRequest(questionId));
  }
}

function dropPendingPermissions(state: AcpSessionState, isModeChange = false): void {
  for (const [questionId, pending] of [...state.pendingPermissions.entries()]) {
    if (!isModeChange || pending.kind !== "elicitation") {
      cancelCard(state, questionId, isModeChange);
    }
  }
  state.approvedSessionPlaces.clear();
}

/**
 * `agy` withdrew its own request `requestId` (`$/cancel_request`): the card it opened closes for Desktop too, and `agy`
 * is answered with the cancellation ACP asks for. A request with no card open is already answered: nothing changes.
 */
function withdrawAgentRequest(state: AcpSessionState, requestId: JsonValue): void {
  for (const [questionId, pending] of state.pendingPermissions.entries()) {
    const isAgents = pending.kind === "permission" || pending.kind === "elicitation";
    if (isAgents && pending.agyRequestId === requestId) {
      cancelCard(state, questionId, false);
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
  runDetachStep(state.deps.log, "close live agy", (): void => live.connection.close());
}

/** Lets go of a dead `agy`: refuses its open permission questions and MCP calls, resets live state and forgets it. */
function detachDeadAcpSession(state: AcpSessionState, connection: AcpConnection): void {
  const { live } = state;
  if (state.isClosed || live?.connection !== connection) {
    return;
  }
  if (state.isFinalizingTurn) {
    state.pendingDeadConnection = connection;
    return;
  }
  state.deps.writeLine(
    notificationFrame(live.sessionId, state.deps.uuid(), {
      subtype: "informational",
      level: "warning",
      content: "The connection to the agent closed unexpectedly.",
    }),
  );
  const lastWords = connection.lastWords().trim();
  if (lastWords.length > 0) {
    state.unusableReason = lastWords;
  }
  detachLiveSession(state, live);
  // The turn `agy` began itself ended with it, and that turn held the launcher's drain: the action runner runs again,
  // so a drain with nothing left before it is answered now, not when the session closes.
  state.kickActions();
}

/** Detaches any dead `agy` connection whose exit arrived while the user turn was finalizing asynchronously. */
function flushPendingDeadAcpSession(state: AcpSessionState): void {
  const dead = state.pendingDeadConnection;
  state.pendingDeadConnection = undefined;
  if (dead !== undefined) {
    detachDeadAcpSession(state, dead);
  }
}

export {
  abandonOpenedAcpSession,
  detachDeadAcpSession,
  dropCards,
  dropPendingPermissions,
  flushPendingDeadAcpSession,
  interruptAcpTurn,
  withdrawAgentRequest,
};
