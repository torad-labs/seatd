import type { AgentAnswer } from "./acp.types.ts";
import { tellSessionState } from "./acp-desktop-state.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { observeStop } from "./acp-hook-tools.service.ts";
import { finishInboxPrompt, recordInboxOutcome, watchInboxResult } from "./acp-inbox-cancel.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { isJoinedPromptAwaitingRead } from "./acp-prompt-reads.policy.ts";
import { keepFirstTurnBaseline } from "./acp-session-context.service.ts";
import { writeSessionCursor } from "./acp-session-cursor.service.ts";
import {
  detachDeadAcpSession,
  dropCards,
  dropPendingPermissions,
  flushPendingDeadAcpSession,
} from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { endPromptTurn } from "./acp-session-turn-result.service.ts";
import { isNativeEndTurn, isOpenerUngiven, turnAnswer } from "./acp-turn-end.service.ts";
import { moveTurn } from "./acp-turn-phase.service.ts";
import { sendUserPrompt } from "./acp-turn-prompt.service.ts";
import { endSteerableTurn, requeueUngivenJoined } from "./acp-turn-steer.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

/**
 * The answer `agy` gives a prompt it was told to stop: a turn the person stopped
 * ends with it when no `agy` was left to give it, so its result says it was stopped as any stopped turn's does.
 */
const CANCELLED_ANSWER: AgentAnswer = { kind: "result", result: { stopReason: "cancelled" } };

interface SavedPromptContext {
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

/**
 * Saves `agy`'s place at the end of a person's turn and waits until the turn's rows and that cursor are written: the
 * session reads as resting, and the next message starts, only after that. An `agy` that ended in the turn has been let
 * go by now (`flushPendingDeadAcpSession`), so for it this saves nothing, on purpose: within a person's turn the cursor
 * moves past the prompt and past each step `agy`'s own transcript recorded, and what a lost `agy` drew after those is
 * handed to the one opened next (`beginPromptTurn`, `openHandoffOf`).
 */
async function saveTurnPlace(state: AcpSessionState, live: LiveSession): Promise<void> {
  writeSessionCursor(state, live);
  await live.drawer.flushTranscript();
}

async function finishPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  finished: {
    readonly answer: AgentAnswer;
    readonly original: Promise<AgentAnswer>;
    readonly uuid: string;
    /** The messages given in its prompt after its own. */
    readonly joined: readonly QueuedUserAction[];
    readonly startedAt: number;
  },
): Promise<void> {
  const { answer, startedAt } = finished;
  let hasWrittenIdle = false;
  let hasClearedBusy = false;
  try {
    // An `agy` that ended lost every ask still open on it, before the cards close for Desktop.
    if (answer.kind === "ended") {
      state.interaction.release(live.connection);
    }
    // Cards close while the turn is still open: Desktop is told it runs until the turn's result says it ended.
    dropCards(state);
    endSteerableTurn(state);
    moveTurn(state, "answered");
    await state.wakeup?.beforeTurnEnd({ isNativeReplyEnd: isNativeEndTurn(answer) });
    const durationMs = Math.max(0, state.deps.now() - startedAt);
    if (await isOpenerUngiven(answer, finished.original)) {
      requeueUngivenJoined(state, finished.joined);
      const pending = state.steer.inboxPrompts.get(finished.uuid);
      if (pending !== undefined) {
        // It was not given, so no read of it can still show.
        finishInboxPrompt(state, pending, live);
      }
    }
    const isAnswered = await endPromptTurn(state, live, { ...finished, durationMs });
    observeStop(state);
    await keepFirstTurnBaseline(state, live);
    if (!state.isClosed) {
      tellDesktopTurnEnded(state, live, isAnswered);
      hasWrittenIdle = true;
      moveTurn(state, "told-ended");
      state.wakeup?.onUserTurnEnded({ isAnswered });
      flushPendingDeadAcpSession(state);
    }
    await saveTurnPlace(state, live);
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
  state.pendingSkillsRefresh ??= saved.skillsRefresh;
  state.hookState.pendingContext ??= saved.hookPendingContext;
}

/**
 * Opens `agy` again for the turn's prompt. With none opened, whatever the reason, the turn ends as the lost one left it,
 * or as stopped (`stoppedAnswerOf`).
 */
async function reopenForTurn(state: AcpSessionState): Promise<LiveSession | undefined> {
  try {
    return await state.ensureLive(state.lastParsedMcp);
  } catch (error: unknown) {
    state.deps.log(`seatd-pipe: agy could not be opened again for its turn: ${describeError(error)}`);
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
    readonly answered: Promise<AgentAnswer>;
    beginTurn(
      live: LiveSession,
      prompt: { readonly answered: Promise<AgentAnswer>; readonly uuid: string; readonly isResent: boolean },
    ): void;
  },
): Promise<
  | {
      readonly live: LiveSession;
      readonly answered: Promise<AgentAnswer>;
      readonly answer: AgentAnswer;
    }
  | undefined
> {
  // The turn is still the person's while `agy` is reopened to be given its prompt again: Desktop is told so.
  dropCards(state);
  endSteerableTurn(state);
  moveTurn(state, "lost");
  giveBackLostTurn(state, deadLive, options);
  // What it had drawn, of work it began itself, is no part of the reply the message gets.
  deadLive.drawer.breakOff({ isLost: true });
  state.hookState.lastAssistantText = "";
  detachDeadAcpSession(state, deadLive.connection);
  flushPendingDeadAcpSession(state);
  // Untold again: the open that follows adds what it finds to it (`handoffAfterReopen`).
  state.pendingHandoff = options.saved.handoff;
  const revived = await reopenForTurn(state);
  restorePromptContext(state, options.saved);
  if (revived === undefined || state.isClosed) {
    return undefined;
  }
  if (options.pending !== undefined) {
    options.pending.onTaken = (): void => recordInboxOutcome(revived, options.entry.uuid, "inbox_entered");
  }
  state.wakeup?.beforeUserTurn();
  // In the same tick as the prompt: a Stop is either this turn's before `agy` has the prompt, or the new `agy`'s. One
  // that came while `agy` opened is seen here too; the open is not undone, and that `agy` stays, idle, for the next
  // message.
  if (isPromptStopped(state, options.entry.uuid)) {
    return { live: revived, answered: options.answered, answer: CANCELLED_ANSWER };
  }
  const answered = sendUserPrompt(state, revived, options.entry, options.joined);
  if (options.pending !== undefined) {
    watchInboxResult(state, options.pending, { live: revived, answered });
  }
  options.beginTurn(revived, { answered, uuid: options.entry.uuid, isResent: true });
  const answer = await turnAnswer(state);
  return { live: revived, answered, answer };
}

async function cleanupAbortedTurn(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly hasStartedTurn: boolean; readonly pending: InboxPrompt | undefined },
): Promise<void> {
  if (options.hasStartedTurn) {
    if (options.pending !== undefined) {
      finishInboxPrompt(state, options.pending, live);
    }
    moveTurn(state, "ended");
    flushPendingDeadAcpSession(state);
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
    readonly answer: AgentAnswer;
    readonly entry: QueuedUserAction;
    readonly pending: InboxPrompt | undefined;
  },
): AgentAnswer {
  const { answer, entry, pending } = options;
  const isDesktopTurn = pending === undefined && entry.peerDelivery === undefined;
  if (answer.kind !== "ended" || !isDesktopTurn || !isPromptStopped(state, entry.uuid)) {
    return answer;
  }
  detachDeadAcpSession(state, live.connection);
  return CANCELLED_ANSWER;
}

/**
 * Whether a turn whose `agy` ended may resend `entry` to a fresh `agy`: always when the lost one was never given it.
 * Else only a person's, before any output was drawn, and never when a steer is still in the turn's prompt chain, or
 * when joined messages were read or sent before `agy`'s reads were seen (#87).
 */
async function canReviveEndedPrompt(
  state: AcpSessionState,
  answer: AgentAnswer,
  options: {
    readonly entry: QueuedUserAction;
    readonly pending: InboxPrompt | undefined;
    readonly joined: readonly QueuedUserAction[];
    readonly answered: Promise<AgentAnswer>;
  },
): Promise<boolean> {
  const { entry, pending, joined, answered } = options;
  const isUngiven = await isOpenerUngiven(answer, answered);
  const isJoinedUnread =
    joined.length === 0 ||
    (state.steer.isAgyWatched && isJoinedPromptAwaitingRead(state.steer.reads, entry.uuid, joined));
  const isUntouched =
    pending === undefined &&
    entry.peerDelivery === undefined &&
    state.steer.activePrompt?.previous === undefined &&
    isJoinedUnread &&
    !state.hasTurnDrawnOutput;
  return (
    answer.kind === "ended" &&
    (isUngiven || isUntouched) &&
    !(state.isClosed || isPromptStopped(state, entry.uuid))
  );
}

export type { SavedPromptContext };
export {
  canReviveEndedPrompt,
  cleanupAbortedTurn,
  finishPromptTurn,
  reviveAndResendPrompt,
  savedPromptContextOf,
  stoppedAnswerOf,
};
