import { failureKindOf } from "./delivery.policy.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import { refuse } from "./messaging-outbox.service.ts";
import type { MessagingState } from "./messaging-state.service.ts";

/** Whether nothing of the message was typed or handed over yet: it is queued, or held before its paste. */
function isUnsent(row: StoredDelivery): boolean {
  return row.state === "queued" || (row.state === "actuating" && row.heldAt !== undefined);
}

/**
 * Takes back a message nothing was sent of, as the outbox has it now: it fails with `reason`, one `failureKindOf` names
 * `withdrawn`, and its lane goes on to the next. True once it is withdrawn, by an earlier call too, and false for one
 * that is at its seat, was sent or settled some other way, which stays as it is, and for one the outbox does not hold.
 */
function withdraw(state: MessagingState, messageId: string, reason: string): boolean {
  const row = state.repository.get(messageId);
  if (row === undefined) {
    return false;
  }
  if (isUnsent(row)) {
    refuse(state, row, { reason });
    state.wake?.(row.recipient);
    return true;
  }
  return row.failureKind === undefined && failureKindOf(row.failureReason) === "withdrawn";
}

export { isUnsent, withdraw };
