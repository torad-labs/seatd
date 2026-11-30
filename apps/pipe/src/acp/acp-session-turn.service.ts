import type { AcpAnswer, JsonRecord, TurnUsage } from "./acp.types.ts";
import { EMPTY_USAGE, stopReasonOf, unusableReasonOf, usageOfPromptResult } from "./acp-control.policy.ts";
import { cancelOpenElicitationsForHuman } from "./acp-elicitation.service.ts";
import { errorResultFrame, sessionStateChangedFrame } from "./acp-frames.policy.ts";
import { isHeldByHooks } from "./acp-hook-admission.policy.ts";
import { admittedVerdictOf, answerBlockedPrompt } from "./acp-hook-admission.service.ts";
import { observeStop } from "./acp-hook-tools.service.ts";
import {
  persistInboxDrop,
  recordInboxOutcome,
  stillAdmitted,
  watchInboxPrompt,
  watchInboxResult,
} from "./acp-inbox-cancel.service.ts";
import {
  markWaitingEnqueued,
  observeQueuedPeerDrop,
  waitForCancellingPrompt,
  yieldToWaitingNow,
} from "./acp-inbox-steer.service.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";
import { settlePeerHandoff } from "./acp-peer-marks.service.ts";
import {
  compactsBeforeAnswering,
  keepFirstTurnBaseline,
  noteStepUsage,
} from "./acp-session-context.service.ts";
import {
  detachDeadAcpSession,
  dropPendingPermissions,
  interruptAcpTurn,
} from "./acp-session-immediate.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { isPromptHeld, turnAnswer } from "./acp-turn-end.service.ts";
import {
  presentUserEntry,
  recordEnqueued,
  sendUserPrompt,
  submitPeerPrompt,
} from "./acp-turn-prompt.service.ts";
import { beginSteerableTurn, endSteerableTurn, steerQueuedUser } from "./acp-turn-steer.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";
import { queuedOriginOf } from "./acp-typed-turn.policy.ts";

/* User turn execution, including intake verdict and independent Desktop turn end. */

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
  const fromTranscript = await state.deps.readAgyUsage?.(live.acpSessionId);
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

function beginPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  prompt: { readonly answered: Promise<AcpAnswer>; readonly uuid: string },
): void {
  state.isTurnRunning = true;
  writeTurnSessionState(state, live, "running");
  live.drawer.beginTurn({ model: state.currentModel, isSilent: false });
  if (compactsBeforeAnswering(state)) {
    live.drawer.showCompacting();
  }
  beginSteerableTurn(state, prompt.answered, prompt.uuid);
  markWaitingEnqueued(state, live);
  steerQueuedUser(state, { isFreshOnly: true });
  // Save the prompt's place now; output appended after this cursor can still appear in a later delta.
  void state.deps.sessionMap?.write(live.sessionId, {
    agySessionId: live.acpSessionId,
    lastSyncedUuid: live.drawer.parentUuid,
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
  const settlement = settlePeerHandoff(state, live, { answer, original, uuid, handoff });
  endSteerableTurn(state);
  state.isTurnRunning = false;
  await settlement;
  dropPendingPermissions(state);
  await state.wakeup?.beforeTurnEnd();
  await endPromptTurn(state, live, { answer, durationMs: Math.max(0, state.deps.now() - startedAt) });
  observeStop(state);
  await keepFirstTurnBaseline(state, live);
  writeTurnSessionState(state, live, "idle");
  await state.deps.sessionMap?.write(live.sessionId, {
    agySessionId: live.acpSessionId,
    lastSyncedUuid: live.drawer.parentUuid,
  });
  await state.sessionRecord.write({ isBusy: false, sessionId: live.sessionId });
  await state.wakeup?.afterUserTurn();
  if (answer.kind === "ended") {
    detachDeadAcpSession(state, live.connection);
  }
}

async function executePromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
  pending: InboxPrompt | undefined,
): Promise<void> {
  const isNow = stringField(entry.line, "priority") === "now" && entry.origin?.kind !== "peer";
  const isBackgroundBusy = state.wakeup?.isSelfTurnActive() === true || isPromptHeld(state);
  if (isNow && state.steer.cancellingPrompt === undefined && isBackgroundBusy) {
    interruptAcpTurn(state);
  }
  await state.sessionRecord.write({ isBusy: true, sessionId: live.sessionId });
  await waitForCancellingPrompt(state);
  if (state.isClosed || !stillAdmitted(state, pending) || yieldToWaitingNow(state, entry, pending)) {
    await state.sessionRecord.write({ isBusy: false, sessionId: live.sessionId });
    return;
  }
  const startedAt = state.deps.now();
  const handoff = state.pendingHandoff;
  state.wakeup?.beforeUserTurn();
  let answered: Promise<AcpAnswer>;
  if (entry.peerDelivery === undefined) {
    if (pending === undefined) {
      await presentUserEntry(state, live, entry);
      state.wakeup?.beforeUserTurn();
    } else {
      pending.onTaken = (): void => recordInboxOutcome(live, entry.uuid, "inbox_entered");
      void presentUserEntry(state, live, { ...entry, isProvisional: true });
    }
    answered = sendUserPrompt(state, live, entry);
    if (pending !== undefined) {
      watchInboxResult(state, pending, { live, answered });
    }
  } else {
    const sent = await submitPeerPrompt(state, live, entry, entry.peerDelivery);
    if (sent === undefined) {
      await state.sessionRecord.write({ isBusy: false, sessionId: live.sessionId });
      return;
    }
    answered = sent.answer;
  }
  beginPromptTurn(state, live, { answered, uuid: entry.uuid });
  const answer = await turnAnswer(state);
  if (!state.isClosed) {
    await finishPromptTurn(state, live, { answer, original: answered, uuid: entry.uuid, handoff, startedAt });
  }
}

async function endPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly answer: AcpAnswer; readonly durationMs: number },
): Promise<void> {
  const { answer, durationMs } = options;
  const window = state.contextWindowOverride ?? live.roster.contextWindow;
  if (answer.kind === "result") {
    live.drawer.endTurn({
      stopReason: stopReasonOf(answer.result),
      error: undefined,
      durationMs,
      usage: await resolveTurnUsage(state, live, answer.result),
      model: state.currentModel,
      window,
    });
    return;
  }
  live.drawer.endTurn({
    stopReason: undefined,
    error: unusableReasonOf(answer, live.connection.lastWords()),
    durationMs,
    usage: EMPTY_USAGE,
    model: state.currentModel,
    window,
  });
}

async function runUserTurn(state: AcpSessionState, entry: QueuedUserAction): Promise<void> {
  if (entry.peerDelivery?.isExpired() === true) {
    return;
  }
  const pending = watchInboxPrompt(state, entry);
  const live = await state.ensureLive({ external: [], sdkNames: [], allNames: [], manifests: new Map() });
  if (state.isClosed || !stillAdmitted(state, pending)) {
    return;
  }
  if (live === undefined) {
    const sessionId = state.resumeSessionId ?? state.earlySessionId;
    if (pending !== undefined) {
      state.steer.inboxPrompts.delete(entry.uuid);
      await persistInboxDrop(state, { live, uuid: entry.uuid, reason: "inbox_rejected" });
    }
    if (entry.peerDelivery !== undefined) {
      entry.peerDelivery.drop(state.unusableReason ?? "agy is unavailable");
      return;
    }
    state.deps.writeLine(
      errorResultFrame(
        // The session the seat last ran, once one opened; until then the one it was started as.
        { sessionId, uuid: () => state.deps.uuid() },
        state.unusableReason ?? "agy is unavailable",
      ),
    );
    return;
  }
  const verdict = await admittedVerdictOf(state, entry);
  if (!stillAdmitted(state, pending)) {
    return;
  }
  if (verdict.kind === "block") {
    state.steer.inboxPrompts.delete(entry.uuid);
    state.wakeup?.beforeUserTurn();
    await answerBlockedPrompt(state, live, { entry, reason: verdict.reason });
    return;
  }
  await executePromptTurn(state, live, entry, pending);
}

function enqueuePriorityNow(state: AcpSessionState, entry: QueuedUserAction, isBusy: boolean): void {
  if (isBusy) {
    state.queuedActions.unshift(entry);
    // A prompt its hooks still read, or blocked, interrupts nothing; it cancels once they let it through.
    if (!isHeldByHooks(state.hookState, entry.line)) {
      interruptAcpTurn(state);
    }
    return;
  }
  const insertAt = state.queuedActions.findIndex((action) => action.kind === "user");
  if (insertAt < 0) {
    state.queuedActions.push(entry);
  } else {
    state.queuedActions.splice(insertAt, 0, entry);
  }
}

function enqueueUserLine(state: AcpSessionState, parsed: JsonRecord, peerDelivery?: PeerDelivery): void {
  const uuid = stringField(parsed, "uuid") ?? state.deps.uuid();
  const origin = queuedOriginOf(parsed);
  const isBusy = state.isTurnRunning || state.wakeup?.isSelfTurnActive() === true || isPromptHeld(state);
  if ((origin === undefined || origin.kind === "human") && !isHeldByHooks(state.hookState, parsed)) {
    cancelOpenElicitationsForHuman(state, parsed, isBusy);
  }
  if (stringField(parsed, "priority") === "now" && origin?.kind !== "peer") {
    enqueuePriorityNow(state, { kind: "user", line: parsed, uuid, isQueued: false, origin }, isBusy);
    state.kickActions();
    return;
  }
  const isQueued = state.isTurnRunning;
  const isPeer = peerDelivery !== undefined;
  let enqueued: Promise<void> | undefined;
  if (isQueued && state.live !== undefined) {
    enqueued = recordEnqueued(state.live, { parsed, uuid, isPeer, log: state.deps.log });
  }
  const entry: QueuedUserAction = {
    kind: "user",
    line: parsed,
    uuid,
    isQueued,
    origin,
    peerDelivery,
    enqueued,
  };
  state.queuedActions.push(entry);
  if (isQueued && state.live !== undefined) {
    observeQueuedPeerDrop(state, { entry, live: state.live });
  }
  steerQueuedUser(state, { isFreshOnly: true });
  state.kickActions();
}

export { enqueueUserLine, runUserTurn };
