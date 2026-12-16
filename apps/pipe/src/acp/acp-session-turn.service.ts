import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { prepareTurnDelivery } from "./acp-delivery.service.ts";
import { closeOpenCardsForHuman } from "./acp-elicitation.service.ts";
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
import { isAnsweredAsStopped, sendNowBarrierOf } from "./acp-stop-unsent.service.ts";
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
  options: { readonly entry: QueuedUserAction; readonly pending: InboxPrompt | undefined },
): Promise<LiveSession | undefined> {
  const { entry, pending } = options;
  await waitForCancellingPrompt(state);
  if (
    state.isClosed ||
    !stillAdmitted(state, pending) ||
    isAnsweredAsStopped(state, entry) ||
    yieldToWaitingNow(state, entry, pending)
  ) {
    return undefined;
  }
  if (state.live !== undefined) {
    return state.live;
  }
  const revived = await state.ensureLive(state.lastParsedMcp);
  if (state.isClosed || !stillAdmitted(state, pending) || isAnsweredAsStopped(state, entry)) {
    return undefined;
  }
  if (revived === undefined) {
    await reportUnavailableTurn(state, entry, { pending });
    return undefined;
  }
  return revived;
}

interface SentTurnPrompt {
  readonly answered: Promise<AcpAnswer>;
  readonly inboxAnswered: PromiseWithResolvers<AcpAnswer> | undefined;
}

async function dispatchTurnPrompt(
  state: AcpSessionState,
  live: LiveSession,
  options: { readonly entry: QueuedUserAction; readonly pending: InboxPrompt | undefined },
): Promise<SentTurnPrompt | undefined> {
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
  } else {
    pending.onTaken = (): void => recordInboxOutcome(live, entry.uuid, "inbox_entered");
    void presentUserEntry(state, live, { ...entry, isProvisional: true }).catch((error: unknown): void => {
      state.deps.log(`seatd-pipe: provisional user entry failed: ${describeError(error)}`);
    });
  }
  await waitForRosterSettle(state, live, entry);
  if (state.isClosed || !stillAdmitted(state, pending) || isAnsweredAsStopped(state, entry)) {
    return undefined;
  }
  // What `agy` began on its own while the message waited ends here: from now on `agy` works on the person's turn.
  state.wakeup?.beforeUserTurn();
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
  await state.sessionRecord.setWorking("prompt", true);
  let currentLive = live;
  let hasStartedTurn = false;
  let hasFinishedTurn = false;
  let inboxAnswered: PromiseWithResolvers<AcpAnswer> | undefined;
  try {
    const readyLive = await resolveLiveAfterCancel(state, { entry, pending });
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
  if (entry.peerDelivery?.isDropped() === true || isAnsweredAsStopped(state, entry)) {
    return;
  }
  const pending = watchInboxPrompt(state, entry);
  const isCancelled = (): boolean => !stillAdmitted(state, pending) || isAnsweredAsStopped(state, entry);
  const verdict = await admittedVerdictOf(state, entry);
  if (entry.peerDelivery?.isDropped() === true || isCancelled()) {
    return;
  }
  // A mode change may have replaced the connection while the prompt waited.
  const live = await state.ensureLive(state.lastParsedMcp);
  if (state.isClosed || isCancelled()) {
    return;
  }
  if (live === undefined) {
    await reportUnavailableTurn(state, entry, { pending });
    return;
  }
  if (verdict.kind === "block") {
    state.steer.inboxPrompts.delete(entry.uuid);
    state.wakeup?.beforeUserTurn();
    await answerBlockedPrompt(state, live, { entry, ...verdict });
    return;
  }
  await executePromptTurn(state, live, entry, pending);
}

function enqueuePriorityNow(state: AcpSessionState, entry: QueuedUserAction, isBusy: boolean): void {
  const barrier = sendNowBarrierOf(state);
  let at = barrier + 1;
  if (!isBusy && barrier < 0) {
    at = state.queuedActions.findIndex((action) => action.kind === "user");
    if (at < 0) {
      at = state.queuedActions.length;
    }
  }
  state.queuedActions.splice(at, 0, entry);
  if (isBusy && !isHeldByHooks(state.hookState, entry.line)) {
    interruptAcpTurn(state);
  }
}

function enqueueUserLine(state: AcpSessionState, parsed: JsonRecord, peerDelivery?: PeerDelivery): void {
  const uuid = stringField(parsed, "uuid") ?? state.deps.uuid();
  const origin = queuedOriginOf(parsed);
  const isBusy = state.isTurnRunning || state.wakeup?.isSelfTurnActive() === true || isPromptHeld(state);
  if (!isHeldByHooks(state.hookState, parsed)) {
    closeOpenCardsForHuman(state, parsed, isBusy);
  }
  const isPeerOrigin = origin !== undefined && origin.kind === "peer";
  if (stringField(parsed, "priority") === "now" && !isPeerOrigin) {
    enqueuePriorityNow(state, { kind: "user", line: parsed, uuid, isQueued: false, origin }, isBusy);
    state.kickActions();
    return;
  }
  const isQueued = state.isTurnRunning;
  const isPeer = peerDelivery !== undefined;
  let queuedLive: LiveSession | undefined;
  let enqueued: Promise<void> | undefined;
  if (isQueued && state.live !== undefined) {
    queuedLive = state.live;
    enqueued = recordEnqueued(queuedLive, { parsed, uuid, isPeer, log: state.deps.log });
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
  observeQueuedPeerDrop(state, { entry, live: queuedLive });
  steerQueuedUser(state, { isFreshOnly: true });
  state.kickActions();
}

export { enqueueUserLine, runUserTurn };
