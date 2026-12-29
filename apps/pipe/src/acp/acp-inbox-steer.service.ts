import type { AgentAnswer } from "./acp.types.ts";
import { hasBlockingCard } from "./acp-card-close.service.ts";
import { describeError } from "./acp-error.policy.ts";
import { isHeldByHooks, isUndecidedByHooks } from "./acp-hook-admission.policy.ts";
import { finishInboxPrompt, isInboxEntry, readSettled, stillAdmitted } from "./acp-inbox-cancel.service.ts";
import { stringField } from "./acp-json.policy.ts";
import type { LiveSession } from "./acp-open.service.ts";
import { isAwaitingRead } from "./acp-prompt-reads.policy.ts";
import { isStoppedMessage, requeueUntaken } from "./acp-requeue.service.ts";
import {
  isHeldInPlace,
  putBackInQueue,
  reorderQueue,
  reviseQueued,
  withdrawFromQueue,
} from "./acp-scheduler.service.ts";
import { detachDeadAcpSession } from "./acp-session-detach.service.ts";
import { type AcpSessionState, type QueuedAction, trackImmediate } from "./acp-session-mcp.service.ts";
import { timerOf, waitOnTimer } from "./acp-timer.service.ts";
import { isNativeEndTurn, isPromptOfTurn, omitPrompt } from "./acp-turn-end.service.ts";
import { recordEnqueued, showSteered, takeUnshownSteer, wasPresented } from "./acp-turn-prompt.service.ts";
import type { ActivePrompt, InboxPrompt, QueuedUserAction } from "./acp-turn-steer.types.ts";

/*
 * What becomes of a message steered into a running turn once `agy` answers the request that carried it, plus
 * queue-ordering helpers that keep `priority: "now"` prompts ahead of waiting user prompts. Typed and peer messages
 * a failed turn left unread go back in send order and come out again if `agy`'s transcript shows it read them; a
 * `seatd` inbox message is settled by its read (`acp-inbox-cancel.service.ts`) or by its request's answer.
 */

const DEFAULT_CANCEL_TIMEOUT_MS = 8000;

/**
 * During a self-turn, skip held prompts for other controls, never for a later mode change. While a card is open no
 * message starts a turn, as none is steered (`steerableHead`): `agy` waits on its own question first.
 * The card holds messages and nothing else: a change sent after a message that waits for it, a mode change included,
 * is made now, as it would be with no message waiting, and the message runs once the card is answered, under what
 * the person chose last. A change sent before a message still goes first (`acp-served-change.service.ts`). No message
 * goes past one sent now that is still to be decided (`holdsMessagesBehind`). A change `agy` takes once its work
 * ends (`isHeldInPlace`) holds the messages sent after it like a held one, and no request.
 * A message a Stop reached is not held by it.
 */
function nextRunnableActionIndex(state: AcpSessionState): number {
  const isCardOpen = hasBlockingCard(state);
  let isMessageHeldPast = false;
  let isNowUndecided = false;
  let isChangeAwaited = false;
  for (const [index, action] of state.queuedActions.entries()) {
    if (isHeldInPlace(action)) {
      isChangeAwaited = true;
    } else if (action.kind === "control") {
      if ((action.beginMode !== undefined && isMessageHeldPast) || action.serving !== undefined) {
        return -1;
      }
      return index;
    } else if (isPassedBy(state, action, isChangeAwaited)) {
      isMessageHeldPast = true;
      isNowUndecided ||= holdsMessagesBehind(state, action);
    } else if (!(isCardOpen || isNowUndecided)) {
      return index;
    }
  }
  return -1;
}

/**
 * Whether the runner passes `action` by where it waits: behind a change `agy` has yet to take, held by its hooks
 * during a self-turn, or being withdrawn. One a Stop reached waits for no change: it is only answered, as stopped.
 */
function isPassedBy(state: AcpSessionState, action: QueuedUserAction, isChangeAwaited: boolean): boolean {
  const isHeldForChange = isChangeAwaited && state.stoppedMessages?.has(action.uuid) !== true;
  const selfTurn = state.wakeup?.isSelfTurnActive() === true;
  const isHeldInSelfTurn = selfTurn && isHeldByHooks(state.hookState, action.line);
  return isHeldForChange || isHeldInSelfTurn || state.cancellingMessageUuids.has(action.uuid);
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
 * to it by placing this entry right behind the waiting `now` prompts so Send now runs first without interrupting. The
 * messages waiting ahead of those would each yield in turn, so they go behind this one, in their order. One a Stop
 * reached or its hooks refused is only answered, so it stays.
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
  const upToNow = state.queuedActions.slice(0, lastNow + 1);
  const isYielding = (action: QueuedAction): boolean =>
    action.kind === "user" &&
    stringField(action.line, "priority") !== "now" &&
    !isStoppedMessage(state, action) &&
    state.hookState.admissions.get(action.line)?.verdict?.kind !== "block";
  const staying = upToNow.filter((action) => !isYielding(action));
  reorderQueue(state, [
    ...staying,
    ...upToNow.filter(isYielding),
    ...state.queuedActions.slice(upToNow.length),
  ]);
  putBackInQueue(state, entry, { at: staying.length });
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

/**
 * Records `enqueue` for any non-`now` user prompt already waiting when a turn starts so the inbox marks it `held`.
 * One Desktop was already shown, as a choice typed on a card is, waits only for its answer and joins no queue.
 */
function markWaitingEnqueued(state: AcpSessionState, live: LiveSession): void {
  for (const action of [...state.queuedActions]) {
    const isWaiting = action.kind === "user" && !action.isQueued && !wasPresented(action);
    if (isWaiting && stringField(action.line, "priority") !== "now") {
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

/** Awaits any held background prompt whose stop is still settling before sending a new prompt. */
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

interface InboxSteer {
  readonly live: LiveSession;
  readonly prompt: ActivePrompt;
  readonly entry: QueuedUserAction;
  readonly pending: InboxPrompt;
}

async function settleByRead(state: AcpSessionState, steer: InboxSteer, settled: AgentAnswer): Promise<void> {
  await readSettled(state, settled);
  if (!stillAdmitted(state, steer.pending)) {
    return;
  }
  finishInboxPrompt(state, steer.pending, steer.live);
  takeUnshownSteer(state.steer, steer.entry);
}

/** Settles a `seatd` inbox message steered into a running turn from its request answer or transcript read. */
function settleInboxSteer(state: AcpSessionState, steer: InboxSteer, settled: AgentAnswer): void {
  if (settled.kind === "refused") {
    omitPrompt(state.steer, steer.prompt);
  }
  if (!stillAdmitted(state, steer.pending)) {
    return;
  }
  if (isNativeEndTurn(settled) && isPromptOfTurn(state.steer, steer.prompt)) {
    return;
  }
  const settling = settleByRead(state, steer, settled);
  steer.pending.settling = settling;
  trackImmediate(state, settling);
}

/** The turn failed: a typed or peer message steered into it is given again, unless `agy` read it. */
function retireSteer(
  state: AcpSessionState,
  failed: { readonly prompt: ActivePrompt; readonly entry: QueuedUserAction; readonly reason: string },
): void {
  omitPrompt(state.steer, failed.prompt);
  if (!isAwaitingRead(state.steer.reads, failed.entry.uuid)) {
    return;
  }
  let requeued = failed.entry;
  if (!takeUnshownSteer(state.steer, failed.entry)) {
    requeued = { ...requeued, isQueued: false, isReplayed: true };
  }
  requeueUntaken(state, [requeued]);
  state.kickActions();
  state.deps.log(`seatd-pipe: agy failed the turn before it read a message (${failed.reason})`);
  state.wakeup
    ?.reconcileNow()
    .catch((error: unknown): void =>
      state.deps.log(`seatd-pipe: could not look for an unread message's read: ${describeError(error)}`),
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
  retireSteer,
  settleInboxSteer,
  waitForCancellingPrompt,
  withdrawReadSteer,
  yieldPlaceOf,
  yieldToWaitingNow,
};
