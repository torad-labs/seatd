import type { StoredDelivery } from "./delivery.types.ts";
import type { MessagingState } from "./messaging-state.service.ts";

/** External transcript appends, peer socket creation and holder recovery have no delivery notification.
 * Bound the extra latency for those observations as before, but only while a row needs one. */
const OBSERVE_MS = 1000;

function release(state: MessagingState, id: string): void {
  state.blocked.get(id)?.();
  state.blocked.delete(id);
}

/** One subscription/deadline per blocked head or unconfirmed write. Never pass a row to a later turn. */
function park(
  state: MessagingState,
  row: StoredDelivery,
  options: {
    readonly shouldWatchInput: boolean;
    readonly delay?: number | undefined;
  },
): void {
  release(state, row.messageId);
  if (!state.wake) {
    return;
  }
  const { recipient, messageId } = row;
  const ready = (): void => state.wake?.(recipient);
  let unwatch: (() => void) | undefined;
  if (options.shouldWatchInput) {
    unwatch = state.watchInput?.(recipient, ready);
  }
  const { delay } = options;
  if (delay === undefined) {
    if (unwatch) {
      state.blocked.set(messageId, unwatch);
    }
    return;
  }
  const timer = state.clock.setTimer(Math.max(0, delay), (): void => {
    state.blocked.delete(messageId);
    unwatch?.();
    ready();
  });
  state.blocked.set(messageId, (): void => {
    unwatch?.();
    state.clock.clearTimer(timer);
  });
}

function watchHead(state: MessagingState, row: StoredDelivery): void {
  const wait = state.waits.get(row.messageId);
  if (!wait) {
    return;
  }
  let delay: number | undefined;
  if (wait.reason === "screen-holds-text") {
    delay = wait.since + state.draftWaitWindowMs - state.clock.now();
  } else if (wait.reason === "seat-reconnecting") {
    const remaining = wait.since + state.inputWaitWindowMs - state.clock.now();
    delay = OBSERVE_MS;
    if (remaining > 0) {
      delay = Math.min(remaining, OBSERVE_MS);
    }
  } else if (wait.reason === "terminal-unreachable" || row.delivery === "channel") {
    delay = OBSERVE_MS;
  }
  park(state, row, { shouldWatchInput: true, delay });
}

/** A receipt look already reads every outstanding row of this recipient. If each row had its
 * own recurring alarm, N staggered writes could make N² reads per second. Share the earliest
 * observation, dropping the alarm when its last row settles, even during shutdown. */
function watchReceipt(state: MessagingState, row: StoredDelivery): void {
  const { recipient, messageId, actuatedAt } = row;
  if (!state.wake || row.state !== "actuated" || actuatedAt === undefined || state.blocked.has(messageId)) {
    return;
  }
  const now = state.clock.now();
  const at = Math.min(now + OBSERVE_MS, actuatedAt + state.pasteConfirmWindowMs);
  const prior = state.observations.get(recipient);
  const ids = prior?.ids ?? new Set<string>();
  ids.add(messageId);
  if (!prior || at < prior.at) {
    if (prior) {
      state.clock.clearTimer(prior.timer);
    }
    const timer = state.clock.setTimer(Math.max(0, at - now), (): void => {
      state.observations.delete(recipient);
      for (const id of ids) {
        state.blocked.delete(id);
      }
      state.wake?.(recipient);
    });
    state.observations.set(recipient, { timer, at, ids });
  }
  state.blocked.set(messageId, (): void => {
    ids.delete(messageId);
    const active = state.observations.get(recipient);
    if (ids.size === 0 && active) {
      state.clock.clearTimer(active.timer);
      state.observations.delete(recipient);
    }
  });
}

export { OBSERVE_MS, park, release, watchHead, watchReceipt };
