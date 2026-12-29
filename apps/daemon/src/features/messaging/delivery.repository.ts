import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DeliveryStateKind, StoredDelivery, WallMs } from "./delivery.types.ts";

export interface DeliveryTargetOptions {
  readonly recipientEpisode?: EpisodeId | undefined;
  /** Daemon-managed and caller-selected keys cannot claim one another's receipts. */
  readonly isManaged?: boolean | undefined;
  /**
   * A name-addressed send pinned to its live run (e.g. for `workId`): its idempotency key stays in the named
   * namespace rather than colliding with explicit `seat_<episode>` keys.
   */
  readonly isNamedKey?: boolean | undefined;
}

/** The native lane state that a channel preparation needs from this recipient alone. */
export interface ChannelPacing {
  readonly outstanding: number;
  readonly receipt?: { readonly text: string; readonly at: number };
}

/**
 * The messaging outbox: one row per sendMessage (docs/cli-reference.md §4.1).
 * Synchronous; each operation commits its row atomically, and `transaction` groups several of them.
 */
export interface DeliveryFact {
  readonly messageId: string;
  readonly state: DeliveryStateKind;
}

export interface DeliveryRepository {
  nextChange(messageId: string, signal: AbortSignal): Promise<DeliveryFact | undefined>;
  /** Persists one stamped delivery. Throws when the idempotency key is already taken for this recipient. */
  insert(delivery: StoredDelivery): void;
  /** The delivery with this id, if any. */
  get(messageId: string): StoredDelivery | undefined;
  /** The key belongs to the address: a reusable name or a specific episode, never both. */
  findByIdempotency(
    recipient: SeatName,
    idempotencyKey: string,
    options?: DeliveryTargetOptions,
  ): StoredDelivery | undefined;
  /** A managed key is unique within its episode, independent of the name used to route the send. */
  findManaged(episode: EpisodeId, idempotencyKey: string): StoredDelivery | undefined;
  /** Schema 21 kept the name but not the episode. Such a key cannot prove or rule out a prior send. */
  legacyMessageId(recipient: SeatName, key: string): string | undefined;
  /** Replaces the row with the same message_id. Throws when missing. */
  update(delivery: StoredDelivery): void;
  /** Every delivery in this state, oldest enqueued first. */
  listByState(state: DeliveryStateKind, recipient?: SeatName): readonly StoredDelivery[];
  /** Every delivery for this recipient, oldest first. */
  listForRecipient(recipient: SeatName): readonly StoredDelivery[];
  /** Native lane budget and the newest receiver receipt, without walking this recipient's history. */
  channelPacingOf(recipient: SeatName): ChannelPacing;
  /** The ordinals of this transcript file's occurrences of this normalized text that confirmed rows hold claims on. */
  claimedOrdinals(path: string, normalizedHash: string): readonly number[];
  /**
   * Deletes up to `limit` of the messages that were over at `overBy` or before, oldest first, and answers how many. A
   * message is over once it is `confirmed`, `unverifiable` or `failed`. One with an idempotency key is never deleted,
   * so a retry always answers its receipt and is not sent twice; nor is one whose text a message not yet over shares,
   * which could then be confirmed on the transcript occurrence this one claimed.
   */
  prune(overBy: WallMs, limit: number): number;
  /**
   * Runs `run` as one unit (docs/cli-reference.md §4.1: the enqueue's dedup lookup, transcript baseline and
   * insert land together). Every write `run` makes commits with it; when `run` throws they are all undone
   * and the error reaches the caller. Calls may nest: an inner throw undoes only the inner writes.
   */
  transaction<Outcome>(run: () => Outcome): Outcome;
}
