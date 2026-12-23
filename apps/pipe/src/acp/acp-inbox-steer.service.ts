import type { AcpAnswer } from "./acp.types.ts";
import { describeError } from "./acp-error.policy.ts";
import { isHeldByHooks, isUndecidedByHooks } from "./acp-hook-admission.policy.ts";
import {
  finishInboxPrompt,
  isInboxEntry,
  isPromptNotAdmitted,
  readSettled,
  stillAdmitted,
} from "./acp-inbox-cancel.service.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { isAwaitingRead } from "./acp-prompt-reads.policy.ts";
import { putBackInQueue, reviseQueued, withdrawFromQueue } from "./acp-scheduler.service.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { type AcpSessionState, trackImmediate } from "./acp-session-mcp.service.ts";
import { stopRefusedSteer } from "./acp-stop-steers.service.ts";
import { timerOf, waitOnTimer } from "./acp-timer.service.ts";
import { isNativeEndTurn, isPromptOfTurn, omitPrompt } from "./acp-turn-end.service.ts";
import { recordEnqueued, showSteered, takeUnshownSteer } from "./acp-turn-prompt.service.ts";
import type { ActivePrompt, InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * What becomes of a message steered into a running turn once `agy` answers the request that carried it, plus
 * queue-ordering helpers that keep `priority: "now"` prompts ahead of waiting user prompts. Typed and peer messages
 * `agy` turns away go back in send order and come out again if `agy`'s transcript shows it read them; a `seatd` inbox
 * message is settled by its read (`acp-inbox-cancel.service.ts`) or by its request's answer.
 */

const DEFAULT_CANCEL_TIMEOUT_MS = 8000;

/**
 * Puts a steered message `agy` turned away back ahead of waiting non-`now` user messages, never ahead of a queued
 * control, keeping send order among refused steers. One to run again stays behind a `priority: "now"` message; one a
 * Stop reached only needs its stopped answer, which belongs to the turn it was shown in, so it goes ahead of a `now`
 * message sent after that turn.
 */
function requeueInSendOrder(state: AcpSessionState, entry: QueuedUserAction): void {
  state.interaction.requeue(entry.uuid, "given back");
  const order = entry.steerOrder ?? 0;
  const isStopped = state.stoppedMessages?.has(entry.uuid) === true;
  const at = state.queuedActions.findIndex((queued) => {
    if (queued.kind !== "user" || (stringField(queued.line, "priority") === "now" && !isStopped)) {
      return false;
    }
    return queued.steerOrder === undefined || queued.steerOrder > order;
  });
  if (at < 0) {
    putBackInQueue(state, entry, { at: state.queuedActions.length });
  } else {
    putBackInQueue(state, entry, { at });
  }
}

/**
 * During a self-turn, skip held prompts for other controls, never for a later mode change. While a card is open no
 * message starts a turn, as none is steered (`steerableHead`): `agy` would refuse it, waiting on its own question.
 * The card holds messages and nothing else: a change sent after a message that waits for it, a mode change included,
 * is made now, as it would be with no message waiting, and the message runs once the card is answered, under what
 * the person chose last. A change sent before a message still goes first (`acp-served-change.service.ts`). No message
 * goes past one sent now that is still to be decided (`holdsMessagesBehind`).
 */
function nextRunnableActionIndex(state: AcpSessionState): number {
  const selfTurn = state.wakeup?.isSelfTurnActive() === true;
  const isCardOpen = state.pendingPermissions.size > 0;
  let isMessageHeldPast = false;
  let isNowUndecided = false;
  for (const [index, action] of state.queuedActions.entries()) {
    if (action.kind === "control") {
      if ((action.beginMode !== undefined && isMessageHeldPast) || action.serving !== undefined) {
        return -1;
      }
      return index;
    }
    const held = selfTurn && isHeldByHooks(state.hookState, action.line);
    if (held || state.cancellingMessageUuids.has(action.uuid)) {
      isMessageHeldPast = true;
      isNowUndecided ||= holdsMessagesBehind(state, action);
    } else if (!(isCardOpen || isNowUndecided)) {
      return index;
    }
  }
  return -1;
}

/**
 * Whether `action`, passed by during a self-turn, holds the messages behind it: one sent now is the next message
 * (`applied`), so until its hooks decide it none goes past it, as none does outside a self-turn, where the runner takes
 * it and waits. One its hooks refused, or a Stop or a withdrawal reached, does not go next and holds nothing.
 */
function holdsMessagesBehind(state: AcpSessionState, action: QueuedUserAction): boolean {
  return (
    stringField(action.line, "priority") === "now" &&
    isUndecidedByHooks(state.hookState, action.line) &&
    !state.cancellingMessageUuids.has(action.uuid) &&
    state.stoppedMessages?.has(action.uuid) !== true
  );
}

/**
 * If an admitted `priority: "now"` prompt arrived while this normal turn was still opening or awaiting hooks, yields
 * to it by placing this entry right behind the waiting `now` prompts so Send now runs first without interrupting.
 */
function yieldToWaitingNow(
  state: AcpSessionState,
  entry: QueuedUserAction,
  pending: InboxPrompt | undefined,
): boolean {
  const lastNow = yieldPlaceOf(state, entry);
  if (lastNow < 0) {
    return false;
  }
  if (pending !== undefined) {
    state.steer.inboxPrompts.delete(entry.uuid);
  }
  putBackInQueue(state, entry, { at: lastNow + 1 });
  return true;
}

/**
 * Where in the queue the last admitted `priority: "now"` message waits, which `entry`, taken for a normal turn, yields
 * to (`yieldToWaitingNow`); -1 when `entry` yields to none: it is itself sent now, or no admitted one waits.
 */
function yieldPlaceOf(state: AcpSessionState, entry: QueuedUserAction): number {
  if (stringField(entry.line, "priority") === "now") {
    return -1;
  }
  return state.queuedActions.findLastIndex(
    (action) =>
      action.kind === "user" &&
      stringField(action.line, "priority") === "now" &&
      !isHeldByHooks(state.hookState, action.line),
  );
}

/** Records `enqueue` for any non-`now` user prompt already waiting when a turn starts so the inbox marks it `held`. */
function markWaitingEnqueued(state: AcpSessionState, live: LiveSession): void {
  for (const action of [...state.queuedActions]) {
    if (action.kind === "user" && !action.isQueued && stringField(action.line, "priority") !== "now") {
      const enqueued = recordEnqueued(live, {
        parsed: action.line,
        uuid: action.uuid,
        isPeer: action.peerDelivery !== undefined,
        log: state.deps.log,
      });
      const updated: QueuedUserAction = { ...action, isQueued: true, enqueued };
      reviseQueued(state, action, updated);
      observeQueuedPeerDrop(state, { entry: updated, live });
    }
  }
}

/** Removes a queued peer entry and records `peer_delivery_dropped` if its delivery is dropped before submission. */
function observeQueuedPeerDrop(
  state: AcpSessionState,
  options: { readonly entry: QueuedUserAction; readonly live: LiveSession | undefined },
): void {
  const { entry, live } = options;
  entry.peerDelivery?.onDrop((): void => {
    const queued = state.queuedActions.find(
      (action) => action === entry || (action.kind === "user" && action.uuid === entry.uuid),
    );
    if (queued !== undefined) {
      withdrawFromQueue(state, queued);
    }
    state.interaction.settleInput(entry.uuid, { status: "dropped", reason: "peer_delivery_dropped" });
    live?.drawer.recordQueueOperation({
      operation: "remove",
      commandUuid: entry.uuid,
      content: undefined,
      reason: "peer_delivery_dropped",
    });
  });
}

/** Awaits any held background prompt whose `session/cancel` is still settling before sending a new prompt. */
async function waitForCancellingPrompt(state: AcpSessionState): Promise<void> {
  const cancelling = state.steer.cancellingPrompt;
  if (cancelling === undefined) {
    return;
  }
  const timeoutMs = state.deps.cancelTimeoutMs ?? DEFAULT_CANCEL_TIMEOUT_MS;
  const wait = waitOnTimer(timerOf(state.deps), timeoutMs);
  const outcome = await Promise.race([
    cancelling.then(
      (): "settled" => "settled",
      (error: unknown): "settled" => {
        state.deps.log(`seatd-pipe: cancelling prompt rejected: ${describeError(error)}`);
        return "settled";
      },
    ),
    wait.done.then((): "timed_out" => "timed_out"),
  ]);
  wait.cancel();
  if (outcome === "timed_out" && state.steer.cancellingPrompt === cancelling) {
    state.steer.cancellingPrompt = undefined;
    state.deps.log(`seatd-pipe: cancelling prompt timed out after ${timeoutMs}ms; detaching hung agy`);
    if (state.live !== undefined) {
      detachDeadAcpSession(state, state.live.connection);
    }
  }
}

function leaveTurn(state: AcpSessionState, prompt: ActivePrompt, refusal: AcpAnswer): void {
  omitPrompt(state.steer, prompt);
  const unreadAt = state.steer.unreadPrompts.lastIndexOf(prompt.uuid);
  if (isPromptNotAdmitted(refusal) && unreadAt >= 0) {
    state.steer.unreadPrompts.splice(unreadAt, 1);
  }
}

function retireRefusedSteer(
  state: AcpSessionState,
  refused: { readonly entry: QueuedUserAction; readonly reason: string; readonly shouldRetry: boolean },
): void {
  const isUnshown = takeUnshownSteer(state.steer, refused.entry);
  if (refused.shouldRetry) {
    let requeued = refused.entry;
    if (!isUnshown) {
      requeued = { ...requeued, isQueued: false, isReplayed: true };
    }
    stopRefusedSteer(state, requeued);
    requeueInSendOrder(state, requeued);
    state.kickActions();
  }
  state.deps.log(`seatd-pipe: agy refused a steered prompt (${refused.reason})`);
}

interface InboxSteer {
  readonly live: LiveSession;
  readonly prompt: ActivePrompt;
  readonly entry: QueuedUserAction;
  readonly pending: InboxPrompt;
}

async function settleByRead(state: AcpSessionState, steer: InboxSteer, settled: AcpAnswer): Promise<void> {
  await readSettled(state, settled);
  if (!stillAdmitted(state, steer.pending)) {
    return;
  }
  finishInboxPrompt(state, steer.pending, { live: steer.live, isRejected: false });
  if (settled.kind === "refused") {
    retireRefusedSteer(state, { entry: steer.entry, reason: settled.message, shouldRetry: false });
  } else {
    takeUnshownSteer(state.steer, steer.entry);
  }
}

/** Settles a `seatd` inbox message steered into a running turn from its request answer or transcript read. */
function settleInboxSteer(state: AcpSessionState, steer: InboxSteer, settled: AcpAnswer): void {
  if (settled.kind === "refused") {
    leaveTurn(state, steer.prompt, settled);
  }
  if (!stillAdmitted(state, steer.pending)) {
    return;
  }
  if (isNativeEndTurn(settled) && isPromptOfTurn(state.steer, steer.prompt)) {
    state.steer.inboxAtEnd.add(steer.pending);
    return;
  }
  if (settled.kind === "refused" && isPromptNotAdmitted(settled)) {
    const isLive = state.live === steer.live && state.pendingDeadConnection === undefined;
    const canRetry = isLive && !state.isClosed && steer.pending.cancels.length === 0;
    if (canRetry) {
      state.steer.inboxPrompts.delete(steer.pending.uuid);
    } else {
      finishInboxPrompt(state, steer.pending, { live: steer.live, isRejected: true });
    }
    retireRefusedSteer(state, { entry: steer.entry, reason: settled.message, shouldRetry: canRetry });
    return;
  }
  trackImmediate(
    state,
    settleByRead(state, steer, settled).catch((error: unknown): void =>
      state.deps.log(
        `seatd-pipe: could not settle a steered message agy did not take to the turn's end: ${describeError(error)}`,
      ),
    ),
  );
}

/** Re-queues a typed or peer steer `agy` refused unless `agy`'s transcript already recorded reading it. */
function retireSteer(
  state: AcpSessionState,
  refused: {
    readonly prompt: ActivePrompt;
    readonly entry: QueuedUserAction;
    readonly refusal: Extract<AcpAnswer, { readonly kind: "refused" }>;
  },
): void {
  leaveTurn(state, refused.prompt, refused.refusal);
  if (!isAwaitingRead(state.steer.reads, refused.entry.uuid)) {
    return;
  }
  retireRefusedSteer(state, { entry: refused.entry, reason: refused.refusal.message, shouldRetry: true });
  state.wakeup
    ?.reconcileNow()
    .catch((error: unknown): void =>
      state.deps.log(`seatd-pipe: could not look for a refused message's read: ${describeError(error)}`),
    );
}

/** Withdraws a re-queued typed or peer steer once `agy`'s transcript shows it already read that prompt. */
function withdrawReadSteer(state: AcpSessionState, uuid: string): void {
  const queued = state.queuedActions.find((action) => action.kind === "user" && action.uuid === uuid);
  if (queued?.kind !== "user" || isInboxEntry(queued)) {
    return;
  }
  withdrawFromQueue(state, queued);
  if (queued.isReplayed !== true) {
    state.steer.unshown.push(queued);
    showSteered(state);
  }
}

export {
  markWaitingEnqueued,
  nextRunnableActionIndex,
  observeQueuedPeerDrop,
  requeueInSendOrder,
  retireSteer,
  settleInboxSteer,
  waitForCancellingPrompt,
  withdrawReadSteer,
  yieldPlaceOf,
  yieldToWaitingNow,
};
