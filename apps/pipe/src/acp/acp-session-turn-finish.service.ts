import type { AcpAnswer, JsonRecord, TurnUsage } from "./acp.types.ts";
import { EMPTY_USAGE, stopReasonOf, unusableReasonOf, usageOfPromptResult } from "./acp-control.policy.ts";
import { describeError } from "./acp-error.policy.ts";
import { errorResultFrame, sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { observeStop } from "./acp-hook-tools.service.ts";
import { persistInboxDrop, recordInboxOutcome } from "./acp-inbox-cancel.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { settlePeerHandoff } from "./acp-peer-marks.service.ts";
import { keepFirstTurnBaseline, noteStepUsage } from "./acp-session-context.service.ts";
import { detachDeadAcpSession, dropPendingPermissions } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { turnAnswer } from "./acp-turn-end.service.ts";
import { sendUserPrompt, waitForRosterSettle } from "./acp-turn-prompt.service.ts";
import { endSteerableTurn } from "./acp-turn-steer.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * Turn completion, usage resolution, and single-retry dead-`agy` revival for `acp-session-turn.service.ts`.
 * Guarantees busy/turn/permission cleanup on every exit path and preserves unconsumed prompt context across revival.
 */

interface SavedPromptContext {
  readonly guidance: string | undefined;
  readonly handoff: AcpSessionState["pendingHandoff"];
  readonly skillsRefresh: string | undefined;
  readonly hookPendingContext: string | undefined;
}

function hasNonZeroUsage(u: TurnUsage): boolean {
  return u.inputTokens + u.outputTokens + u.cacheReadInputTokens + u.cacheCreationInputTokens > 0;
}

async function resolveTurnUsage(
  state: AcpSessionState,
  live: LiveSession,
  result: JsonRecord,
): Promise<TurnUsage> {
  const fromAcp = usageOfPromptResult(result);
  if (hasNonZeroUsage(fromAcp)) {
    state.lastUsage = fromAcp;
    return fromAcp;
  }
  const fromTranscript = await state.deps.readAgyUsage?.(live.acpSessionId).catch((error: unknown) => {
    state.deps.log(`seatd-pipe: could not read agy turn usage: ${describeError(error)}`);
  });
  if (fromTranscript !== undefined && hasNonZeroUsage(fromTranscript)) {
    noteStepUsage(state, fromTranscript);
    return fromTranscript;
  }
  return fromAcp;
}

function writeTurnSessionState(state: AcpSessionState, live: LiveSession, value: "running" | "idle"): void {
  state.deps.writeLine(
    sessionStateChangedFrame({ sessionId: live.sessionId, uuid: () => state.deps.uuid() }, value),
  );
}

/** Desktop is told the session rests, unless a turn `agy` began on its own is still open: that turn's end says so. */
function tellDesktopTurnEnded(state: AcpSessionState, live: LiveSession): void {
  if (state.wakeup?.isSelfTurnActive() !== true) {
    writeTurnSessionState(state, live, "idle");
  }
}

async function endPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly answer: AcpAnswer; readonly uuid: string; readonly durationMs: number },
): Promise<void> {
  const { answer, durationMs } = options;
  const window = state.contextWindowOverride ?? live.roster.contextWindow;
  if (answer.kind === "result") {
    live.drawer.endTurn({
      userMessageUuid: options.uuid,
      stopReason: stopReasonOf(answer.result),
      error: undefined,
      durationMs,
      usage: await resolveTurnUsage(state, live, answer.result),
      model: state.currentModel,
      window,
    });
    return;
  }
  let detail = live.connection.lastWords();
  if (detail.length === 0) {
    detail = state.unusableReason ?? "";
  }
  live.drawer.endTurn({
    userMessageUuid: options.uuid,
    stopReason: undefined,
    error: unusableReasonOf(answer, detail),
    durationMs,
    usage: EMPTY_USAGE,
    model: state.currentModel,
    window,
  });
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
    endSteerableTurn(state);
    state.isTurnRunning = false;
    await settlement;
    dropPendingPermissions(state);
    await state.wakeup?.beforeTurnEnd();
    await endPromptTurn(state, live, { answer, uuid, durationMs: Math.max(0, state.deps.now() - startedAt) });
    observeStop(state);
    await keepFirstTurnBaseline(state, live);
    if (!state.isClosed) {
      tellDesktopTurnEnded(state, live);
      hasWrittenIdle = true;
    }
    await live.drawer.flushTranscript();
    await state.deps.sessionMap?.write(live.sessionId, {
      agySessionId: live.acpSessionId,
      lastSyncedUuid: live.drawer.parentUuid,
    });
    await state.sessionRecord.setWorking("prompt", false);
    hasClearedBusy = true;
    await state.wakeup?.afterUserTurn();
  } finally {
    state.isTurnRunning = false;
    endSteerableTurn(state);
    dropPendingPermissions(state);
    if (!(hasWrittenIdle || state.isClosed)) {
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
  if (state.pendingBridgeGuidance === undefined && saved.guidance !== undefined) {
    state.pendingBridgeGuidance = saved.guidance;
  }
  if (state.pendingHandoff === undefined && saved.handoff !== undefined) {
    state.pendingHandoff = saved.handoff;
  }
  if (state.pendingSkillsRefresh === undefined && saved.skillsRefresh !== undefined) {
    state.pendingSkillsRefresh = saved.skillsRefresh;
  }
  if (state.hookState.pendingContext === undefined && saved.hookPendingContext !== undefined) {
    state.hookState.pendingContext = saved.hookPendingContext;
  }
}

async function reportUnavailableTurn(
  state: AcpSessionState,
  entry: QueuedUserAction,
  options: { readonly pending: InboxPrompt | undefined },
): Promise<void> {
  const { pending } = options;
  const sessionId = state.resumeSessionId ?? state.earlySessionId;
  if (pending !== undefined) {
    state.steer.inboxPrompts.delete(entry.uuid);
    await persistInboxDrop(state, { live: undefined, uuid: entry.uuid, reason: "inbox_rejected" });
  }
  if (entry.peerDelivery !== undefined) {
    entry.peerDelivery.drop(state.unusableReason ?? "agy is unavailable");
    return;
  }
  if (!state.isClosed) {
    state.deps.writeLine(
      errorResultFrame(
        // The session the seat last ran, once one opened; until then the one it was started as.
        { sessionId, uuid: () => state.deps.uuid() },
        state.unusableReason ?? "agy is unavailable",
        entry.uuid,
      ),
    );
  }
}

async function reviveAndResendPrompt(
  state: AcpSessionState,
  deadLive: LiveSession,
  options: {
    readonly entry: QueuedUserAction;
    readonly pending: InboxPrompt | undefined;
    readonly saved: SavedPromptContext;
    beginTurn(
      live: LiveSession,
      prompt: { readonly answered: Promise<AcpAnswer>; readonly uuid: string },
    ): void;
  },
): Promise<
  | { readonly live: LiveSession; readonly answered: Promise<AcpAnswer>; readonly answer: AcpAnswer }
  | undefined
> {
  endSteerableTurn(state);
  state.isTurnRunning = false;
  dropPendingPermissions(state);
  detachDeadAcpSession(state, deadLive.connection);
  const revived = await state.ensureLive(state.lastParsedMcp);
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
  const answered = sendUserPrompt(state, revived, options.entry);
  options.beginTurn(revived, { answered, uuid: options.entry.uuid });
  const answer = await turnAnswer(state);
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
    state.isTurnRunning = false;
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

function canReviveEndedPrompt(
  state: AcpSessionState,
  answer: AcpAnswer,
  options: { readonly entry: QueuedUserAction; readonly pending: InboxPrompt | undefined },
): boolean {
  return (
    answer.kind === "ended" &&
    options.pending === undefined &&
    options.entry.peerDelivery === undefined &&
    !(state.hasTurnDrawnOutput || state.isClosed)
  );
}

export type { SavedPromptContext };
export {
  canReviveEndedPrompt,
  cleanupAbortedTurn,
  finishPromptTurn,
  forwardInboxSettlement,
  reportUnavailableTurn,
  reviveAndResendPrompt,
  savedPromptContextOf,
  writeTurnSessionState,
};
