import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { closeOpenCardsForHuman } from "./acp-card-settle.service.ts";
import { tellCommandLifecycle } from "./acp-command-lifecycle.service.ts";
import { prepareTurnDelivery } from "./acp-delivery.service.ts";
import { waitsForCard } from "./acp-elicitation.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { arrivalStopOf } from "./acp-hook-admission.policy.ts";
import { admittedVerdictOf, answerBlockedPrompt } from "./acp-hook-admission.service.ts";
import {
  recordInboxOutcome,
  stillAdmitted,
  watchInboxPrompt,
  watchInboxResult,
} from "./acp-inbox-cancel.service.ts";
import {
  observeQueuedPeerDrop,
  waitForCancellingPrompt,
  yieldToWaitingNow,
} from "./acp-inbox-steer.service.ts";
import { admitToTrace } from "./acp-input-admission.service.ts";
import { stringField } from "./acp-json.policy.ts";
import { enqueueMcpMutation } from "./acp-mcp-refresh.service.ts";
import type { LiveSession } from "./acp-open.service.ts";
import type { PeerDelivery } from "./acp-peer.types.ts";
import { answerOfRefusedOpener } from "./acp-refused-opener.service.ts";
import { admitToQueue } from "./acp-scheduler.service.ts";
import { enqueuePriorityNow } from "./acp-send-now.service.ts";
import { interruptAcpTurn } from "./acp-session-detach.service.ts";
import type { AcpSessionState } from "./acp-session-mcp.service.ts";
import { recoverBackendDrop } from "./acp-session-recovery.service.ts";
import { beginPromptTurn } from "./acp-session-turn-begin.service.ts";
import {
  canReviveEndedPrompt,
  cleanupAbortedTurn,
  finishPromptTurn,
  forwardInboxSettlement,
  reviveAndResendPrompt,
  savedPromptContextOf,
  stoppedAnswerOf,
} from "./acp-session-turn-finish.service.ts";
import { reportUnavailableTurn } from "./acp-session-turn-result.service.ts";
import { isReadWatchable, joinUnreadSteers, showAtRead, takeHeldBehind } from "./acp-steer-read.service.ts";
import { forgetStop, isAnsweredAsStopped } from "./acp-stop-unsent.service.ts";
import { isPromptHeld, turnAnswer } from "./acp-turn-end.service.ts";
import { isTurnInProgress } from "./acp-turn-progress.service.ts";
import {
  presentUserEntry,
  recordEnqueued,
  sendUserPrompt,
  submitPeerPrompt,
  waitForRosterSettle,
} from "./acp-turn-prompt.service.ts";
import { steerQueuedUser } from "./acp-turn-steer.service.ts";
import type { InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";
import { queuedOriginOf } from "./acp-typed-turn.policy.ts";

/* User turn execution, including intake verdict and independent Desktop turn end. */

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
    yieldToWaitingNow(state, entry, pending) ||
    waitsForCard(state, entry, pending)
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

/** A turn's prompt, and whether it is given again to an `agy` opened in place of a lost one. */
type TurnPrompt = Parameters<typeof beginPromptTurn>[2];

interface SentTurnPrompt {
  readonly answered: Promise<AcpAnswer>;
  readonly inboxAnswered: PromiseWithResolvers<AcpAnswer> | undefined;
  /** The messages given in the prompt after the turn's own (`takeHeldBehind`). */
  readonly joined: readonly QueuedUserAction[];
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
    beginPromptTurn(state, live, { answered: sent.answer, uuid: entry.uuid, isResent: false });
    return { answered: sent.answer, inboxAnswered: undefined, joined: [] };
  }
  // One `agy` already holds is shown at `agy`'s read of it (`acp-steer-read.service.ts`), when reads can be seen.
  if (pending === undefined && (entry.isHeldByAgy !== true || !isReadWatchable(state))) {
    await presentUserEntry(state, live, entry);
  } else if (pending !== undefined) {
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
  // `agy` reads the copies it kept of messages it let go of with this prompt and does not act on them (agy 1.5.32).
  const joined = takeHeldBehind(state, pending);
  const answered = sendUserPrompt(state, live, entry, joined);
  let inboxAnswered: PromiseWithResolvers<AcpAnswer> | undefined;
  if (pending !== undefined) {
    inboxAnswered = Promise.withResolvers<AcpAnswer>();
    watchInboxResult(state, pending, { live, answered: inboxAnswered.promise });
  }
  showAtRead(state, entry, joined);
  // Begin the turn synchronously after sendUserPrompt so updates emitted in the same microtask land in-turn.
  beginPromptTurn(state, live, { answered, uuid: entry.uuid, isResent: false });
  if (entry.isHeldByAgy === true) {
    // It goes on the turn `agy` let go of: a message that turn's `agy` refused is given again in it, not after it.
    steerQueuedUser(state);
  }
  return { answered, inboxAnswered, joined };
}

function interruptBackgroundForNow(state: AcpSessionState, entry: QueuedUserAction): void {
  const isNow = stringField(entry.line, "priority") === "now" && entry.origin?.kind !== "peer";
  const isBackgroundBusy = state.wakeup?.isSelfTurnActive() === true || isPromptHeld(state);
  if (isNow && state.steer.cancellingPrompt === undefined && isBackgroundBusy) {
    interruptAcpTurn(state);
  }
}

async function executePromptTurn(
  state: AcpSessionState,
  live: LiveSession,
  entry: QueuedUserAction,
  pending: InboxPrompt | undefined,
): Promise<void> {
  interruptBackgroundForNow(state, entry);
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
    let answer = await answerOfRefusedOpener(await turnAnswer(state), answered);
    if (canReviveEndedPrompt(state, answer, { entry, pending, joined: sent.joined })) {
      const retried = await reviveAndResendPrompt(state, currentLive, {
        entry,
        joined: joinUnreadSteers(state, { entry, joined: sent.joined }),
        pending,
        saved,
        answered,
        beginTurn: (revived: LiveSession, prompt: TurnPrompt): void =>
          beginPromptTurn(state, revived, prompt),
      });
      if (retried !== undefined) {
        ({ live: currentLive, answered, answer } = retried);
      }
    }
    if (state.promptStop?.warning !== undefined) {
      answer = await recoverBackendDrop(state, currentLive, answer);
    }
    answer = stoppedAnswerOf(state, currentLive, { answer, entry, pending });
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

async function takeUserTurn(state: AcpSessionState, entry: QueuedUserAction): Promise<void> {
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

/** The action runner's turn for `entry`. A failure is the runner's to answer (`recoverFailedAction`), mark and all. */
async function runUserTurn(state: AcpSessionState, entry: QueuedUserAction): Promise<void> {
  await takeUserTurn(state, entry);
  forgetStop(state, entry);
}

function enqueueUserLine(state: AcpSessionState, parsed: JsonRecord, peerDelivery?: PeerDelivery): void {
  const uuid = stringField(parsed, "uuid") ?? state.deps.uuid();
  const origin = queuedOriginOf(parsed);
  admitToTrace(state.interaction, parsed, { uuid, isPeer: peerDelivery !== undefined });
  const isBusy = isTurnInProgress(state);
  // Typed in place of an answer, it closes the open cards as it comes, unless a hook may still block it. One waiting
  // only for a mode change closes them now: that change may wait behind a message an open card holds.
  if (state.hookState.admissions.get(parsed)?.hasPromptHooks !== true) {
    closeOpenCardsForHuman(state, parsed);
  }
  const isPeerOrigin = origin !== undefined && origin.kind === "peer";
  if (stringField(parsed, "priority") === "now" && !isPeerOrigin) {
    const stop = arrivalStopOf(state.hookState, parsed, isBusy);
    enqueuePriorityNow(state, { kind: "user", line: parsed, uuid, isQueued: false, origin }, { stop });
    state.kickActions();
    return;
  }
  const isPeer = peerDelivery !== undefined;
  let queuedLive: LiveSession | undefined;
  let enqueued: Promise<void> | undefined;
  if (state.isTurnRunning && state.live !== undefined) {
    queuedLive = state.live;
    enqueued = recordEnqueued(queuedLive, { parsed, uuid, isPeer, log: state.deps.log });
  }
  const entry: QueuedUserAction = {
    kind: "user",
    line: parsed,
    uuid,
    isQueued: state.isTurnRunning,
    origin,
    peerDelivery,
    enqueued,
  };
  admitToQueue(state, entry);
  tellCommandLifecycle(state, { entry, lifecycle: "queued" });
  observeQueuedPeerDrop(state, { entry, live: queuedLive });
  steerQueuedUser(state, { isFreshOnly: true });
  state.kickActions();
}

export { enqueueUserLine, runUserTurn };
