import type { SeatName } from "#kernel/seat-name.ts";
import { transitionDelivery } from "./delivery.machine.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import type { MessageChannelOutcome, PreparedMessage } from "./message-channel.port.ts";
import { actuating, advance, commit, refuse, settleActuated } from "./messaging-outbox.service.ts";
import type { MessagingState } from "./messaging-state.service.ts";

/**
 * When a refused message's hold window starts: a session that handed the message back runs on and takes it once what
 * it waits for is through, so each hand-back starts the window again and the window counts only after they stop.
 */
function holdSinceOf(outcome: MessageChannelOutcome, heldSince: number | undefined): number | undefined {
  if (outcome.kind === "refused" && outcome.isHandedBack === true) {
    return undefined;
  }
  return heldSince;
}

/**
 * Freeze the actual route before enqueue: a later default change cannot alter a user turn. A message to a pipe seat
 * that is not a person's own turn goes to its inbox whatever its profile says, so an inbox switched off fails it
 * there and never makes it a turn of the user's (32-pipe-seats.md).
 */
export function channelRoute(
  state: MessagingState,
  request: { readonly recipient: SeatName; readonly delivery?: "terminal" },
): "terminal" | "channel" {
  if (request.delivery === "terminal") {
    return "terminal";
  }
  if (
    state.submit.isPipeSeat?.(request.recipient) === true ||
    state.channels?.supports(request.recipient) === true
  ) {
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
      sender: row.sender,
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
  advance(state, row, {
    to: actuating(row),
    changes: { heldAt: since, holdReason: undefined, updatedAt: now },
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
    readonly send: (() => Promise<MessageChannelOutcome>) | undefined;
  },
): Promise<"waiting" | "passed"> {
  const { failures } = options;
  let outcome: MessageChannelOutcome;
  try {
    if (options.send === undefined) {
      throw new Error("prepared native message disappeared after intent");
    }
    outcome = await options.send();
  } catch (error) {
    failures.push(error);
    outcome = { kind: "uncertain", reason: "message channel threw after intent" };
  }
  try {
    if (outcome.kind === "refused" && outcome.retryable === true) {
      return holdNative(state, ready, {
        since: holdSinceOf(outcome, options.heldSince),
        reason: outcome.reason,
      });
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
        to: transitionDelivery({ kind: ready.state }, { kind: "actuationUncertain" }).state,
        changes: { attempts: 0, screenHash: undefined, actuatedAt: state.clock.now() },
      });
    }
  } catch (error) {
    // The next cycle settles an interrupted intent as uncertain, never sends it again.
    failures.push(error);
  }
  return "passed";
}
