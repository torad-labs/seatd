import type { SeatName } from "#kernel/seat-name.ts";
import { transitionDelivery } from "./delivery.machine.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import { OBSERVE_MS, park } from "./delivery-wakes.service.ts";
import type { MessageChannelOutcome, PreparedMessage } from "./message-channel.port.ts";
import { actuating, advance, commit, defer, refuse, settleActuated } from "./messaging-outbox.service.ts";
import { type MessagingState, waitFor } from "./messaging-state.service.ts";

/**
 * Freeze the actual route before enqueue: a later default change cannot alter a user turn. A message to a pipe seat
 * that is not a person's own turn goes to its inbox whatever its profile says, so an inbox switched off fails it
 * there and never makes it a turn of the user's (docs/architecture.md).
 */
export function channelRoute(
  state: MessagingState,
  request: { readonly recipient: SeatName; readonly delivery?: "terminal" },
): "terminal" | "channel" {
  if (request.delivery !== "terminal" && state.submit.isPipeSeat?.(request.recipient) === true) {
    return "channel";
  }
  return "terminal";
}

/** Receipt time follows receiver admission; setup delay cannot shorten the receiver's quiet window. */
export function prepareChannel(state: MessagingState, row: StoredDelivery): PreparedMessage | undefined {
  const pacing = state.repository.channelPacingOf(row.recipient);
  return state.channels?.prepare(
    {
      recipient: row.recipient,
      messageId: row.messageId,
      text: row.text,
      session: row.recipientSession,
    },
    pacing.outstanding,
    pacing.receipt,
  );
}

/** Only a proven zero-byte refusal may be held for another native attempt. */
export function holdNative(
  state: MessagingState,
  row: StoredDelivery,
  options: { readonly since: number | undefined; readonly reason: string },
): "waiting" | "passed" {
  const now = state.clock.now();
  const since = options.since ?? now;
  if (now - since >= state.modalHoldWindowMs) {
    refuse(state, row, { reason: options.reason });
    return "passed";
  }
  state.waits.delete(row.messageId);
  advance(state, row, {
    to: actuating(row),
    changes: { heldAt: since, holdReason: undefined, updatedAt: now },
  });
  park(state, row, {
    shouldWatchInput: false,
    delay: Math.min(OBSERVE_MS, since + state.modalHoldWindowMs - now),
  });
  return "waiting";
}

/** The intent has already been persisted. Only proven zero-byte refusals may retry; ambiguity never does. */
export async function deliverOverChannel(
  state: MessagingState,
  ready: StoredDelivery,
  options: {
    readonly failures: unknown[];
    readonly heldSince: number | undefined;
    send(): Promise<MessageChannelOutcome>;
  },
): Promise<"waiting" | "passed"> {
  const { failures } = options;
  let outcome: MessageChannelOutcome;
  try {
    outcome = await options.send();
  } catch (error) {
    failures.push(error);
    outcome = { kind: "uncertain", reason: "message channel threw after intent" };
  }
  try {
    if (outcome.kind === "waits") {
      defer(state, ready);
      waitFor(state, ready, outcome.wait);
      return "waiting";
    }
    if (outcome.kind === "refused" && outcome.retryable === true) {
      return holdNative(state, ready, { since: options.heldSince, reason: outcome.reason });
    }
    if (outcome.kind === "sent") {
      commit(
        state,
        settleActuated(state, ready, {
          attempts: 0,
          screenHash: undefined,
          actuatedAt: state.clock.now(),
          isSubmitSeen: false,
        }),
      );
    } else if (outcome.kind === "refused") {
      refuse(state, ready, { reason: outcome.reason });
    } else {
      advance(state, ready, {
        to: transitionDelivery({ kind: ready.state }, { kind: "actuationUncertain" }),
        changes: { attempts: 0, screenHash: undefined, actuatedAt: state.clock.now() },
      });
    }
  } catch (error) {
    // The next cycle settles an interrupted intent as uncertain, never sends it again.
    failures.push(error);
  }
  return "passed";
}
