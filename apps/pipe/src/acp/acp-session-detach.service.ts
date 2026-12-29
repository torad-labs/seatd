import { messageOf } from "@seatd/protocol/thrown-error";
import type { AgyConnection } from "./acp.types.ts";
import type { CancelledBy } from "./acp-card-decision.policy.ts";
import { withdrawCard } from "./acp-card-settle.service.ts";
import { endHookCalls } from "./acp-desktop-check.service.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { cancelMcpCalls } from "./acp-mcp-forward.service.ts";
import { warningFrame } from "./acp-notifications.policy.ts";
import { resetAgyMcp } from "./acp-session-bridge.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import type { PendingPermission } from "./acp-session-state.types.ts";
import { refuseHeld } from "./acp-waiting-asks.service.ts";

/*
 * Stopping and detaching an `agy` turn or dead process: cancels open Desktop permission questions and elicitations,
 * stops `agy` for interrupts, and cleans up every live-process cache (relayed listings, wakeup handle, bridge
 * sessions, and transcript flush) when detaching a dead or hung `agy`.
 */

/**
 * Why cards are withdrawn: the turn ended; the person stopped it; everything `agy` was at is over, as it was let go or
 * nobody can answer any more; or Desktop switched to dontAsk.
 */
type CardsEnd = "turn-end" | "stopped" | "all-over" | "mode-change";

/**
 * A card that outlives `end`: what the translator asks the person about work beside the turn is not the turn's, nor
 * agy's call, and no mode answers a question for the person.
 */
function isKept(card: PendingPermission, end: CardsEnd): boolean {
  return (
    (end !== "all-over" && card.kind === "own_question") ||
    (end === "mode-change" && card.kind === "elicitation")
  );
}

/**
 * Withdraws every open card that `end` does not keep. A turn's end leaves a subagent's call that Desktop still checks,
 * which works on past it, and what a subagent asked meanwhile, which is asked once the end is written
 * (`askAllHeld`).
 */
function dropPendingPermissions(state: AcpSessionState, end: CardsEnd = "turn-end"): void {
  const isModeChange = end === "mode-change";
  let by: CancelledBy = "turn-ended";
  if (isModeChange) {
    by = "dont-ask";
  }
  for (const [questionId, pending] of [...state.pendingPermissions.entries()]) {
    if (!isKept(pending, end)) {
      withdrawCard(state, questionId, by);
    }
  }
  if (isModeChange) {
    // What waits to be asked is asked under the new mode, inside the turn, whose calls stay closed.
    state.desktopGrants.drop();
  } else if (end === "turn-end") {
    refuseHeld(state, (ask) => !ask.isSubagents);
    state.desktopGrants.endTurn();
  } else {
    refuseHeld(state);
    endHookCalls(state);
    if (end === "stopped") {
      state.desktopGrants.stop();
    } else {
      state.desktopGrants.clear();
    }
  }
}

/** The call an open card asks about; none for a card of the translator's own. */
function callOfCard(card: PendingPermission): string | undefined {
  if (card.kind === "permission") {
    return card.callId;
  }
  if (card.kind === "elicitation") {
    return card.plan.toolCallId;
  }
  return undefined;
}

/**
 * `agy` waits for no answer about the call any more: the card it opened closes for Desktop too. A call with no card
 * open is already answered: nothing changes.
 */
function withdrawAgentRequest(state: AcpSessionState, callId: string): void {
  if (refuseHeld(state, (ask) => ask.callId === callId)) {
    return;
  }
  for (const [questionId, pending] of state.pendingPermissions.entries()) {
    if (callOfCard(pending) === callId) {
      withdrawCard(state, questionId, "withdrawn");
      tellSessionState(state);
      return;
    }
  }
}

/** Drops the cards and tells Desktop the state that leaves, while the session can still tell it. */
function dropCards(state: AcpSessionState, end: CardsEnd = "turn-end"): void {
  const hasCards = state.pendingPermissions.size > 0;
  dropPendingPermissions(state, end);
  if (hasCards && !state.isClosed) {
    tellSessionState(state);
  }
}

/**
 * Stops the running turn or held background prompt, disarms reply-end, cancels `agy`, notes the Stop for the turn's
 * prompt, and resets wakeup state.
 */
function interruptAgyTurn(state: AcpSessionState): void {
  dropCards(state, "stopped");
  // A call that Desktop still answers would hold `agy` in the turn, and may be waiting for the person.
  cancelMcpCalls(state);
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
    state.promptStop.backoff?.end();
  }
  state.live?.connection.stop();
  state.wakeup?.onInterrupt();
}

/** Runs each step of a session's `close` or an `agy`'s `detach` it is given: one that throws is logged, and skips none. */
function stepRunner(
  log: (line: string) => void,
  kind: "close" | "detach",
): (label: string, step: () => void) => void {
  return (label: string, step: () => void): void => {
    try {
      step();
    } catch (error: unknown) {
      log(`seatd-pipe: ${kind} step (${label}) failed: ${messageOf(error)}`);
    }
  };
}

/** Clears every live-session cache, closes the drawer and connection, and forgets `live`. */
function detachLiveSession(state: AcpSessionState, live: NonNullable<AcpSessionState["live"]>): void {
  const { log } = state.deps;
  const runStep = stepRunner(log, "detach");
  runStep("settle pending changes", (): void => live.settleChanges?.());
  runStep("drop cards", (): void => dropCards(state, "all-over"));
  // Wakeup detach first: `closeSelfTurn` needs `state.live` set to emit the final result, idle and cursor.
  runStep("detach wakeup", (): void => state.wakeup?.detachLive());
  state.live = undefined;
  state.promptStop?.backoff?.end();
  state.interaction.release(live.connection);
  state.steer.heldPrompt = undefined;
  state.steer.cancellingPrompt = undefined;
  runStep("reset MCP", (): void => resetAgyMcp(state));
  runStep("drawer close", (): void => live.drawer.close());
  runStep("flush transcript", (): void => {
    const flushed = live.drawer.flushTranscript().catch((error: unknown): void => {
      log(`seatd-pipe: could not flush transcript while detaching dead agy: ${messageOf(error)}`);
    });
    state.pendingTranscriptFlush = state.pendingTranscriptFlush.then(() => flushed);
    trackImmediate(state, flushed);
  });
  runStep("close live agy", (): void => live.connection.close());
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
  stepRunner(state.deps.log, "detach")("close live agy", (): void => live.connection.close());
}

/**
 * Lets go of a dead `agy`: refuses its open permission questions and MCP calls, resets live state and forgets it. EOF
 * can win the race with the prompt answer: an open turn keeps its watcher through beforeTurnEnd, so a buffered read is
 * seen before retirement. The connection's end has answered its prompt.
 */
function detachDeadAcpSession(state: AcpSessionState, connection: AgyConnection): void {
  const { live } = state;
  if (state.isClosed || live?.connection !== connection || state.pendingDeadConnection === connection) {
    return;
  }
  // Desktop is told immediately. Only teardown waits for the prompt's result.
  state.deps.writeLine(
    warningFrame(live.sessionId, state.deps.uuid(), "The connection to the agent closed unexpectedly."),
  );
  if (state.isTurnRunning || state.isFinalizingTurn) {
    state.pendingDeadConnection = connection;
    state.steer.replied = undefined;
    state.promptStop?.backoff?.end();
    // Nobody waits for the answers any more, and Desktop would read a question from an `agy` that is gone.
    refuseHeld(state);
    endHookCalls(state);
    return;
  }
  releaseDeadSession(state, live);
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

/** Settles once no `agy` is being opened or let go of, so what follows is asked of the one that stays, if any. */
async function untilNoOpen(state: AcpSessionState): Promise<void> {
  let opening: Promise<unknown> | undefined = state.liveOpening;
  if (state.pendingDeadConnection !== undefined) {
    opening = waitForFinalization(state);
  }
  if (state.isClosed || opening === undefined) {
    return;
  }
  await opening.catch((error: unknown): void => {
    // The open's own callers answer its failure; what waited is then done to whatever the open left.
    state.deps.log(`seatd-pipe: a change waited for an open of agy that failed: ${messageOf(error)}`);
  });
  await untilNoOpen(state);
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
  detachDeadAcpSession,
  dropCards,
  dropPendingPermissions,
  flushPendingDeadAcpSession,
  interruptAgyTurn,
  stepRunner,
  untilNoOpen,
  waitForFinalization,
  withdrawAgentRequest,
};
