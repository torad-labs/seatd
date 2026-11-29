import type { SeatName } from "#kernel/seat-name.ts";
import type { DeliveryStateKind, StoredDelivery } from "./delivery.types.ts";

/** The native lane state that a channel preparation needs from this recipient alone. */
export interface ChannelPacing {
  readonly outstanding: number;
  readonly receipt?: { readonly text: string; readonly at: number };
}

/**
 * The messaging outbox: one row per sendMessage (15-fleet-commands.md §4.1).
 * Synchronous; each operation commits its row atomically, and `transaction` groups several of them.
 */
export interface DeliveryRepository {
  /** Persists one stamped delivery. Throws when the idempotency key is already taken for this recipient. */
  insert(delivery: StoredDelivery): void;
  /** The delivery with this id, if any. */
  get(messageId: string): StoredDelivery | undefined;
  /** The delivery with this recipient + idempotency key, if any (for dedup). */
  findByIdempotency(recipient: SeatName, idempotencyKey: string): StoredDelivery | undefined;
  /** Replaces the row with the same message_id. Throws when missing. */
  update(delivery: StoredDelivery): void;
  /** Every delivery in this state, oldest enqueued first. */
  listByState(state: DeliveryStateKind): readonly StoredDelivery[];
  /** Every delivery for this recipient, oldest first. */
  listForRecipient(recipient: SeatName): readonly StoredDelivery[];
  /** Native lane budget and the newest receiver receipt, without walking this recipient's history. */
  channelPacingOf(recipient: SeatName): ChannelPacing;
  /** The ordinals of this transcript file's occurrences of this normalized text that confirmed rows hold claims on. */
  claimedOrdinals(path: string, normalizedHash: string): readonly number[];
  /**
   * Runs `run` as one unit (15-fleet-commands.md §4.1: the enqueue's dedup lookup, transcript baseline and
   * insert land together). Every write `run` makes commits with it; when `run` throws they are all undone
   * and the error reaches the caller. Calls may nest: an inner throw undoes only the inner writes.
   */
  transaction<Outcome>(run: () => Outcome): Outcome;
}
