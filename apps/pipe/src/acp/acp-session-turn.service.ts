import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { prepareTurnDelivery } from "./acp-delivery.service.ts";
import { cancelOpenElicitationsForHuman } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { isHeldByHooks } from "./acp-hook-admission.policy.ts";
import { admittedVerdictOf, answerBlockedPrompt } from "./acp-hook-admission.service.ts";
import {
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
import { enqueueMcpMutation } from "./acp-mcp-refresh.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";
import { compactsBeforeAnswering } from "./acp-session-context.service.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import {
  canReviveEndedPrompt,
  cleanupAbortedTurn,
  finishPromptTurn,
  forwardInboxSettlement,
  reportUnavailableTurn,
  reviveAndResendPrompt,
  savedPromptContextOf,
  writeTurnSessionState,
} from "./acp-session-turn-finish.service.ts";
import { isPromptHeld, turnAnswer } from "./acp-turn-end.service.ts";
import {
  presentUserEntry,
  recordEnqueued,
  sendUserPrompt,
  submitPeerPrompt,
  waitForRosterSettle,
} from "./acp-turn-prompt.service.ts";
import { beginSteerableTurn, steerQueuedUser } from "./acp-turn-steer.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";
import { queuedOriginOf } from "./acp-typed-turn.policy.ts";

/* User turn execution, including intake verdict and independent Desktop turn end. */

function beginPromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  prompt: { readonly answered: Promise<AcpAnswer>; readonly uuid: string },
): void {
  state.isTurnRunning = true;
  state.hasTurnDrawnOutput = false;
  writeTurnSessionState(state, live, "running");
  live.drawer.beginTurn({ model: state.currentModel, isSilent: false });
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

async function resolveLiveAfterCancel(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly entry: QueuedUserAction; readonly pending: InboxPrompt | undefined },
): Promise<LiveSession | undefined> {
  await waitForCancellingPrompt(state);
  if (
    state.isClosed ||
    !stillAdmitted(state, options.pending) ||
    yieldToWaitingNow(state, options.entry, options.pending)
  ) {
    return undefined;
  }
  if (state.live !== undefined) {
    return live;
  }
  const revived = await state.ensureLive(state.lastParsedMcp);
  if (state.isClosed || !stillAdmitted(state, options.pending)) {
    return undefined;
  }
  if (revived === undefined) {
    await reportUnavailableTurn(state, options.entry, { pending: options.pending });
    return undefined;
  }
  return revived;
}

async function dispatchTurnPrompt(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly entry: QueuedUserAction; readonly pending: InboxPrompt | undefined },
): Promise<
  | {
      readonly answered: Promise<AcpAnswer>;
      readonly inboxAnswered: PromiseWithResolvers<AcpAnswer> | undefined;
    }
  | undefined
> {
  const { entry, pending } = options;
  // In line with the session's MCP server changes: a brief built while one is applied would name half of it.
  await enqueueMcpMutation(state, () => prepareTurnDelivery(state, live));
  state.wakeup?.beforeUserTurn();
  if (entry.peerDelivery !== undefined) {
    const sent = await submitPeerPrompt(state, live, entry, entry.peerDelivery);
    if (sent === undefined) {
      return undefined;
    }
    beginPromptTurn(state, live, { answered: sent.answer, uuid: entry.uuid });
    return { answered: sent.answer, inboxAnswered: undefined };
  }
  if (pending === undefined) {
    await presentUserEntry(state, live, entry);
    state.wakeup?.beforeUserTurn();
  } else {
    pending.onTaken = (): void => recordInboxOutcome(live, entry.uuid, "inbox_entered");
    void presentUserEntry(state, live, { ...entry, isProvisional: true }).catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: provisional user entry failed: ${describeError(error)}`);
    });
  }
  await waitForRosterSettle(state, live, entry);
  if (state.isClosed || !stillAdmitted(state, pending)) {
    return undefined;
  }
  const answered = sendUserPrompt(state, live, entry);
  let inboxAnswered: PromiseWithResolvers<AcpAnswer> | undefined;
  if (pending !== undefined) {
    inboxAnswered = Promise.withResolvers<AcpAnswer>();
    watchInboxResult(state, pending, { live, answered: inboxAnswered.promise });
  }
  // Begin the turn synchronously after sendUserPrompt so updates emitted in the same microtask land in-turn.
  beginPromptTurn(state, live, { answered, uuid: entry.uuid });
  return { answered, inboxAnswered };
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
  let currentLive = live;
  let hasStartedTurn = false;
  let hasFinishedTurn = false;
  let inboxAnswered: PromiseWithResolvers<AcpAnswer> | undefined;
  try {
    const readyLive = await resolveLiveAfterCancel(state, live, { entry, pending });
    if (readyLive === undefined) {
      return;
    }
    currentLive = readyLive;
    const startedAt = state.deps.now();
    const saved = savedPromptContextOf(state);
    const sent = await dispatchTurnPrompt(state, currentLive, { entry, pending });
    if (sent === undefined) {
      return;
    }
    let { answered } = sent;
    ({ inboxAnswered } = sent);
    hasStartedTurn = true;
    let answer = await turnAnswer(state);
    if (canReviveEndedPrompt(state, answer, { entry, pending })) {
      const retried = await reviveAndResendPrompt(state, currentLive, {
        entry,
        pending,
        saved,
        beginTurn: (
          revived: LiveSession,
          prompt: { readonly answered: Promise<AcpAnswer>; readonly uuid: string },
        ): void => beginPromptTurn(state, revived, prompt),
      });
      if (retried !== undefined) {
        ({ live: currentLive, answered, answer } = retried);
      }
    }
    if (inboxAnswered !== undefined) {
      forwardInboxSettlement(state, inboxAnswered, answered);
      inboxAnswered = undefined;
    }
    if (!state.isClosed) {
      hasFinishedTurn = true;
      await finishPromptTurn(state, currentLive, {
        answer,
        original: answered,
        uuid: entry.uuid,
        handoff: saved.handoff,
        startedAt,
      });
    }
  } finally {
    inboxAnswered?.resolve({ kind: "ended" });
    if (!hasFinishedTurn) {
      await cleanupAbortedTurn(state, currentLive, { hasStartedTurn });
    }
  }
}

async function runUserTurn(state: AcpSessionState, entry: QueuedUserAction): Promise<void> {
  if (entry.peerDelivery?.isDropped() === true) {
    return;
  }
  const pending = watchInboxPrompt(state, entry);
  const live = await state.ensureLive({ external: [], sdkNames: [], allNames: [], manifests: new Map() });
  if (state.isClosed || !stillAdmitted(state, pending)) {
    return;
  }
  if (live === undefined) {
    await reportUnavailableTurn(state, entry, { pending });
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
  const isHumanOrigin = origin === undefined || origin.kind === "human";
  if (isHumanOrigin && !isHeldByHooks(state.hookState, parsed)) {
    cancelOpenElicitationsForHuman(state, parsed, isBusy);
  }
  const isPeerOrigin = origin !== undefined && origin.kind === "peer";
  if (stringField(parsed, "priority") === "now" && !isPeerOrigin) {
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
