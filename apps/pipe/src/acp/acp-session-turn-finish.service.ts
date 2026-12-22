import type { AcpAnswer } from "./acp.types.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { observeStop } from "./acp-hook-tools.service.ts";
import { recordInboxOutcome } from "./acp-inbox-cancel.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { settlePeerHandoff } from "./acp-peer-marks.service.ts";
import { isJoinedPromptAwaitingRead } from "./acp-prompt-reads.policy.ts";
import { answerOfRefusedOpener } from "./acp-refused-opener.service.ts";
import { keepFirstTurnBaseline } from "./acp-session-context.service.ts";
import { advanceSessionCursor } from "./acp-session-cursor.service.ts";
import {
  detachDeadAcpSession,
  dropCards,
  dropPendingPermissions,
  flushPendingDeadAcpSession,
} from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { endPromptTurn } from "./acp-session-turn-result.service.ts";
import { turnAnswer } from "./acp-turn-end.service.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import { sendUserPrompt, waitForRosterSettle } from "./acp-turn-prompt.service.ts";
import { endSteerableTurn } from "./acp-turn-steer.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

/**
 * The answer `agy` gives a prompt it was told to cancel (ACP's stop reason `cancelled`): a turn the person stopped
 * ends with it when no `agy` was left to give it, so its result says it was stopped as any stopped turn's does.
 */
const CANCELLED_ANSWER: AcpAnswer = { kind: "result", result: { stopReason: "cancelled" } };

interface SavedPromptContext {
  readonly guidance: string | undefined;
  readonly handoff: AcpSessionState["pendingHandoff"];
  readonly skillsRefresh: string | undefined;
  readonly hookPendingContext: string | undefined;
}

/**
 * Desktop is told the state the session is in once the person's turn ended (`acp-desktop-state.service.ts`). A turn
 * with no result (`isAnswered` false), its message given again as the next turn, is still open for Desktop: it is told
 * nothing, as while `agy` is reopened to be given a prompt again.
 */
function tellDesktopTurnEnded(state: AcpSessionState, live: LiveSession, isAnswered = true): void {
  if (isAnswered) {
    tellSessionState(state, live);
  }
}

async function finishPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  finished: {
    readonly answer: AcpAnswer;
    readonly original: Promise<AcpAnswer>;
    readonly uuid: string;
    readonly handoff: AcpSessionState["pendingHandoff"];
    readonly startedAt: number;
  },
): Promise<void> {
  const { answer, original, uuid, handoff, startedAt } = finished;
  let hasWrittenIdle = false;
  let hasClearedBusy = false;
  try {
    const settlement = settlePeerHandoff(state, live, { answer, original, uuid, handoff });
    // An `agy` that ended lost every ask still open on it, before the cards close for Desktop.
    if (answer.kind === "ended") {
      state.interaction.release(live.connection);
    }
    // Cards close while the turn is still open: Desktop is told it runs until the turn's result says it ended.
    dropCards(state);
    endSteerableTurn(state);
    moveTurn(state, "answered");
    await settlement;
    dropPendingPermissions(state);
    await state.wakeup?.beforeTurnEnd();
    const durationMs = Math.max(0, state.deps.now() - startedAt);
    const isAnswered = await endPromptTurn(state, live, { answer, uuid, durationMs });
    observeStop(state);
    await keepFirstTurnBaseline(state, live);
    if (!state.isClosed) {
      tellDesktopTurnEnded(state, live, isAnswered);
      hasWrittenIdle = true;
      moveTurn(state, "told-ended");
      state.wakeup?.onUserTurnEnded({ isAnswered });
      flushPendingDeadAcpSession(state);
    }
    await live.drawer.flushTranscript();
    await advanceSessionCursor(state, live);
    await state.sessionRecord.setWorking("prompt", false);
    hasClearedBusy = true;
    await state.wakeup?.afterUserTurn();
  } finally {
    moveTurn(state, "ended");
    flushPendingDeadAcpSession(state);
    endSteerableTurn(state);
    // The old cards were closed before the result. A new card can already be waiting on Desktop.
    if (!(hasWrittenIdle || state.isClosed)) {
      dropPendingPermissions(state);
      tellDesktopTurnEnded(state, live);
    }
    if (!hasClearedBusy) {
      await state.sessionRecord.setWorking("prompt", false).catch((error: unknown) => {
        state.deps.log(`seatd-pipe: could not clear busy record at turn end: ${describeError(error)}`);
      });
    }
    if (answer.kind === "ended") {
      detachDeadAcpSession(state, live.connection);
    }
  }
}

function restorePromptContext(state: AcpSessionState, saved: SavedPromptContext): void {
  state.pendingBridgeGuidance ??= saved.guidance;
  state.pendingHandoff ??= saved.handoff;
  state.pendingSkillsRefresh ??= saved.skillsRefresh;
  state.hookState.pendingContext ??= saved.hookPendingContext;
}

/**
 * Opens `agy` again for the turn's prompt. An open that fails after the person stopped the turn gives no `agy`, and the
 * turn ends as stopped (`stoppedAnswerOf`); without a Stop the failure is the turn's, as before.
 */
async function reopenUnlessStopped(
  state: AcpSessionState,
  entry: QueuedUserAction,
): Promise<LiveSession | undefined> {
  try {
    return await state.ensureLive(state.lastParsedMcp);
  } catch (error: unknown) {
    if (!isPromptStopped(state, entry.uuid)) {
      throw error;
    }
    state.deps.log(`seatd-pipe: agy could not be opened again for a stopped turn: ${describeError(error)}`);
    return undefined;
  }
}

/** The turn of the lost `agy` ends with its messages given back: the `agy` opened in its place is given them again. */
function giveBackLostTurn(
  state: AcpSessionState,
  lost: LiveSession,
  given: { readonly entry: QueuedUserAction; readonly joined: readonly QueuedUserAction[] },
): void {
  for (const { uuid } of given.joined) {
    state.interaction.requeue(uuid, "to be given again");
  }
  state.interaction.endTurn(lost.connection, {
    opener: given.entry.uuid,
    outcome: "requeued",
    stopReason: undefined,
  });
}

async function reviveAndResendPrompt(
  state: AcpSessionState,
  deadLive: LiveSession,
  options: {
    readonly entry: QueuedUserAction;
    readonly joined: readonly QueuedUserAction[];
    readonly pending: InboxPrompt | undefined;
    readonly saved: SavedPromptContext;
    readonly answered: Promise<AcpAnswer>;
    beginTurn(
      live: LiveSession,
      prompt: { readonly answered: Promise<AcpAnswer>; readonly uuid: string; readonly isResent: boolean },
    ): void;
  },
): Promise<
  | { readonly live: LiveSession; readonly answered: Promise<AcpAnswer>; readonly answer: AcpAnswer }
  | undefined
> {
  // The turn is still the person's while `agy` is reopened to be given its prompt again: Desktop is told so.
  dropCards(state);
  endSteerableTurn(state);
  moveTurn(state, "lost");
  giveBackLostTurn(state, deadLive, options);
  detachDeadAcpSession(state, deadLive.connection);
  const revived = await reopenUnlessStopped(state, options.entry);
  restorePromptContext(state, options.saved);
  if (revived === undefined || state.isClosed) {
    return undefined;
  }
  if (options.pending !== undefined) {
    options.pending.onTaken = (): void => recordInboxOutcome(revived, options.entry.uuid, "inbox_entered");
  }
  state.wakeup?.beforeUserTurn();
  if (options.entry.peerDelivery === undefined) {
    await waitForRosterSettle(state, revived, options.entry);
    if (state.isClosed) {
      return undefined;
    }
  }
  // In the same tick as the prompt: a Stop is either this turn's before `agy` has the prompt, or the new `agy`'s. One
  // that came while `agy` opened is seen here too; the open is not undone, and that `agy` stays, idle, for the next
  // message.
  if (isPromptStopped(state, options.entry.uuid)) {
    return { live: revived, answered: options.answered, answer: CANCELLED_ANSWER };
  }
  const answered = sendUserPrompt(state, revived, options.entry, options.joined);
  options.beginTurn(revived, { answered, uuid: options.entry.uuid, isResent: true });
  const answer = await answerOfRefusedOpener(await turnAnswer(state), answered);
  return { live: revived, answered, answer };
}

function forwardInboxSettlement(
  state: AcpSessionState,
  target: PromiseWithResolvers<AcpAnswer>,
  answered: Promise<AcpAnswer>,
): void {
  void answered.then(
    (settled: AcpAnswer): void => target.resolve(settled),
    (error: unknown): void => {
      state.deps.log(`seatd-pipe: prompt answer rejected while settling inbox: ${describeError(error)}`);
      target.resolve({ kind: "ended" });
    },
  );
}

async function cleanupAbortedTurn(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly hasStartedTurn: boolean },
): Promise<void> {
  if (options.hasStartedTurn) {
    moveTurn(state, "ended");
    endSteerableTurn(state);
    dropPendingPermissions(state);
    if (!state.isClosed) {
      tellDesktopTurnEnded(state, live);
    }
  }
  await state.sessionRecord.setWorking("prompt", false).catch((error: unknown): void => {
    state.deps.log(`seatd-pipe: could not clear busy record after turn exit: ${describeError(error)}`);
  });
}

function savedPromptContextOf(state: AcpSessionState): SavedPromptContext {
  return {
    guidance: state.pendingBridgeGuidance,
    handoff: state.pendingHandoff,
    skillsRefresh: state.pendingSkillsRefresh,
    hookPendingContext: state.hookState.pendingContext,
  };
}

/** Whether a Stop came for the turn's prompt `uuid` since `agy` was given it. */
function isPromptStopped(state: AcpSessionState, uuid: string): boolean {
  return state.promptStop?.uuid === uuid && state.promptStop.isStopped;
}

/**
 * A Desktop turn the person stopped, whose `agy` was lost before answering, ends as stopped: the lost `agy` is let go,
 * and the prompt is not given again. Any other answer is the turn's own.
 */
function stoppedAnswerOf(
  state: AcpSessionState,
  live: LiveSession,
  options: {
    readonly answer: AcpAnswer;
    readonly entry: QueuedUserAction;
    readonly pending: InboxPrompt | undefined;
  },
): AcpAnswer {
  const { answer, entry, pending } = options;
  const isDesktopTurn = pending === undefined && entry.peerDelivery === undefined;
  if (answer.kind !== "ended" || !isDesktopTurn || !isPromptStopped(state, entry.uuid)) {
    return answer;
  }
  detachDeadAcpSession(state, live.connection);
  return CANCELLED_ANSWER;
}

/**
 * Whether a turn whose `agy` ended before drawing any output may resend `entry` to a fresh `agy`: never when a steer
 * is still in the turn's prompt chain, or when joined messages were read or sent before `agy`'s reads were seen (#87).
 */
function canReviveEndedPrompt(
  state: AcpSessionState,
  answer: AcpAnswer,
  options: {
    readonly entry: QueuedUserAction;
    readonly pending: InboxPrompt | undefined;
    readonly joined: readonly QueuedUserAction[];
  },
): boolean {
  const { entry, pending, joined } = options;
  const isJoinedUnread =
    joined.length === 0 ||
    (state.steer.isAgyWatched && isJoinedPromptAwaitingRead(state.steer.reads, entry.uuid, joined));
  return (
    answer.kind === "ended" &&
    pending === undefined &&
    entry.peerDelivery === undefined &&
    state.steer.activePrompt?.previous === undefined &&
    isJoinedUnread &&
    !(state.hasTurnDrawnOutput || state.isClosed || isPromptStopped(state, entry.uuid))
  );
}

export type { SavedPromptContext };
export {
  canReviveEndedPrompt,
  cleanupAbortedTurn,
  finishPromptTurn,
  forwardInboxSettlement,
  reviveAndResendPrompt,
  savedPromptContextOf,
  stoppedAnswerOf,
};
