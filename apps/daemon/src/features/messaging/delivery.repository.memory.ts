import { CommittedChanges } from "#kernel/committed-changes.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type {
  ChannelPacing,
  DeliveryFact,
  DeliveryRepository,
  DeliveryTargetOptions,
} from "./delivery.repository.ts";
import type { DeliveryStateKind, StoredDelivery, WallMs } from "./delivery.types.ts";

interface Outbox {
  readonly byId: Map<string, StoredDelivery>;
  /** Address and key to the id of the message that holds that idempotency key. */
  readonly idempotencyIndex: Map<string, string>;
  readonly channelPacing: Map<SeatName, RecipientPacing>;
  readonly insertionOrder: Map<string, number>;
  nextInsertionOrder: number;
}

interface CachedReceipt {
  readonly messageId: string;
  readonly text: string;
  readonly at: number;
  readonly order: number;
}

interface RecipientPacing {
  readonly outstanding: Set<string>;
  readonly confirmed: Map<string, CachedReceipt>;
  latest: CachedReceipt | undefined;
}

function managedKey(episode: EpisodeId, key: string): string {
  return JSON.stringify([episode, key]);
}

function idempotencyKeyFor(recipient: SeatName, key: string, target?: DeliveryTargetOptions): string {
  if (target?.isManaged === true && target.recipientEpisode !== undefined) {
    return managedKey(target.recipientEpisode, key);
  }
  if (target?.recipientEpisode === undefined || target.isNamedKey === true) {
    return JSON.stringify([recipient, undefined, key]);
  }
  return JSON.stringify([recipient, target.recipientEpisode, key]);
}

function restore<Key, Value>(target: Map<Key, Value>, saved: ReadonlyMap<Key, Value>): void {
  target.clear();
  for (const [key, value] of saved) {
    target.set(key, value);
  }
}

function recipientPacing(outbox: Outbox, recipient: SeatName): RecipientPacing {
  let pacing = outbox.channelPacing.get(recipient);
  if (pacing === undefined) {
    pacing = { outstanding: new Set(), confirmed: new Map(), latest: undefined };
    outbox.channelPacing.set(recipient, pacing);
  }
  return pacing;
}

function isChannelActuated(delivery: StoredDelivery): boolean {
  return delivery.delivery === "channel" && delivery.state === "actuated";
}

function isChannelConfirmed(delivery: StoredDelivery): boolean {
  return delivery.delivery === "channel" && delivery.state === "confirmed";
}

function laterReceipt(left: CachedReceipt, right: CachedReceipt): CachedReceipt {
  if (left.at > right.at || (left.at === right.at && left.order > right.order)) {
    return left;
  }
  return right;
}

function refreshLatest(pacing: RecipientPacing): void {
  let latest: CachedReceipt | undefined;
  for (const receipt of pacing.confirmed.values()) {
    if (latest === undefined) {
      latest = receipt;
    } else {
      latest = laterReceipt(latest, receipt);
    }
  }
  pacing.latest = latest;
}

function removePacing(outbox: Outbox, delivery: StoredDelivery): void {
  if (isChannelActuated(delivery)) {
    const pacing = recipientPacing(outbox, delivery.recipient);
    pacing.outstanding.delete(delivery.messageId);
  }
  if (isChannelConfirmed(delivery)) {
    const pacing = recipientPacing(outbox, delivery.recipient);
    pacing.confirmed.delete(delivery.messageId);
    refreshLatest(pacing);
  }
}

function addPacing(outbox: Outbox, delivery: StoredDelivery): void {
  if (isChannelActuated(delivery)) {
    recipientPacing(outbox, delivery.recipient).outstanding.add(delivery.messageId);
  }
  if (isChannelConfirmed(delivery)) {
    const receipt: CachedReceipt = {
      messageId: delivery.messageId,
      text: delivery.text,
      at: delivery.updatedAt,
      order: outbox.insertionOrder.get(delivery.messageId) ?? 0,
    };
    const pacing = recipientPacing(outbox, delivery.recipient);
    pacing.confirmed.set(delivery.messageId, receipt);
    if (pacing.latest === undefined) {
      pacing.latest = receipt;
    } else {
      pacing.latest = laterReceipt(pacing.latest, receipt);
    }
  }
}

function insertDelivery(outbox: Outbox, delivery: StoredDelivery): void {
  if (outbox.byId.has(delivery.messageId)) {
    throw new Error(`delivery ${delivery.messageId} is already stored`);
  }
  if (delivery.idempotencyKey !== undefined) {
    const indexKey = idempotencyKeyFor(delivery.recipient, delivery.idempotencyKey, delivery);
    if (outbox.idempotencyIndex.has(indexKey)) {
      throw new Error(`idempotency ${indexKey} is already stored`);
    }
    outbox.idempotencyIndex.set(indexKey, delivery.messageId);
  }
  outbox.byId.set(delivery.messageId, delivery);
  outbox.insertionOrder.set(delivery.messageId, outbox.nextInsertionOrder);
  outbox.nextInsertionOrder += 1;
  addPacing(outbox, delivery);
}

function findByIdempotencyIn(outbox: Outbox, indexKey: string): StoredDelivery | undefined {
  const messageId = outbox.idempotencyIndex.get(indexKey);
  if (messageId === undefined) {
    return undefined;
  }
  return outbox.byId.get(messageId);
}

function updateDelivery(outbox: Outbox, delivery: StoredDelivery): void {
  const previous = outbox.byId.get(delivery.messageId);
  if (previous === undefined) {
    throw new Error(`delivery ${delivery.messageId} is not stored`);
  }
  removePacing(outbox, previous);
  outbox.byId.set(delivery.messageId, delivery);
  addPacing(outbox, delivery);
}

/** The deliveries `matches` accepts, oldest enqueued first. */
function listWhere(outbox: Outbox, matches: (row: StoredDelivery) => boolean): readonly StoredDelivery[] {
  return [...outbox.byId.values()].filter(matches).sort((left, right) => left.enqueuedAt - right.enqueuedAt);
}

function channelPacingOf(outbox: Outbox, recipient: SeatName): ChannelPacing {
  const pacing = outbox.channelPacing.get(recipient);
  if (pacing === undefined) {
    return { outstanding: 0 };
  }
  if (pacing.latest === undefined) {
    return { outstanding: pacing.outstanding.size };
  }
  return {
    outstanding: pacing.outstanding.size,
    receipt: { text: pacing.latest.text, at: pacing.latest.at },
  };
}

function claimedOrdinalsOf(outbox: Outbox, path: string, normalizedHash: string): readonly number[] {
  return [...outbox.byId.values()].flatMap((row: StoredDelivery): number[] => {
    if (row.claim?.path === path && row.normalizedHash === normalizedHash) {
      return [row.claim.ordinal];
    }
    return [];
  });
}

const OVER_STATES: ReadonlySet<DeliveryStateKind> = new Set<DeliveryStateKind>([
  "confirmed",
  "unverifiable",
  "failed",
]);

function prune(outbox: Outbox, over: { readonly by: WallMs; readonly limit: number }): number {
  const rows = [...outbox.byId.values()];
  const openTexts = new Set(
    rows.filter((row) => !OVER_STATES.has(row.state)).map((row) => row.normalizedHash),
  );
  const pruned = rows
    .filter(
      (row) =>
        OVER_STATES.has(row.state) &&
        row.idempotencyKey === undefined &&
        row.updatedAt <= over.by &&
        !openTexts.has(row.normalizedHash),
    )
    .sort((left, right) => left.updatedAt - right.updatedAt)
    .slice(0, over.limit);
  for (const row of pruned) {
    removePacing(outbox, row);
    outbox.byId.delete(row.messageId);
    outbox.insertionOrder.delete(row.messageId);
  }
  return pruned.length;
}

// The single thread cannot interleave a synchronous `run`, so atomicity here is only the undo:
// a throw puts both maps back as they were when this call began, nesting included.
function runInTransaction<Outcome>(outbox: Outbox, run: () => Outcome): Outcome {
  const savedRows = new Map(outbox.byId);
  const savedIndex = new Map(outbox.idempotencyIndex);
  const savedPacing = new Map(
    [...outbox.channelPacing].map(([recipient, pacing]) => [
      recipient,
      {
        outstanding: new Set(pacing.outstanding),
        confirmed: new Map(pacing.confirmed),
        latest: pacing.latest,
      },
    ]),
  );
  const savedOrder = new Map(outbox.insertionOrder);
  const savedNextOrder = outbox.nextInsertionOrder;
  try {
    return run();
  } catch (error) {
    restore(outbox.byId, savedRows);
    restore(outbox.idempotencyIndex, savedIndex);
    restore(outbox.channelPacing, savedPacing);
    restore(outbox.insertionOrder, savedOrder);
    outbox.nextInsertionOrder = savedNextOrder;
    throw error;
  }
}

/** The outbox in memory, with separate named, pinned and managed idempotency keys. */
export function createDeliveryRepositoryMemory(): DeliveryRepository {
  const outbox: Outbox = {
    byId: new Map(),
    idempotencyIndex: new Map(),
    channelPacing: new Map(),
    insertionOrder: new Map(),
    nextInsertionOrder: 0,
  };

  const changes = new CommittedChanges<DeliveryFact>();
  function publish({ messageId, state }: StoredDelivery): void {
    changes.publish(messageId, { messageId, state });
  }
  return {
    nextChange: (messageId: string, signal: AbortSignal): Promise<DeliveryFact | undefined> =>
      changes.next(messageId, signal),
    insert: (delivery: StoredDelivery): void => {
      insertDelivery(outbox, delivery);
      publish(delivery);
    },
    get: (messageId: string): StoredDelivery | undefined => outbox.byId.get(messageId),
    findByIdempotency: (
      recipient: SeatName,
      key: string,
      options?: DeliveryTargetOptions,
    ): StoredDelivery | undefined => findByIdempotencyIn(outbox, idempotencyKeyFor(recipient, key, options)),
    findManaged: (episode: EpisodeId, key: string): StoredDelivery | undefined =>
      findByIdempotencyIn(outbox, managedKey(episode, key)),
    // This outbox was never a store at schema 21, so no key in it is an old one.
    legacyMessageId: (): undefined => undefined,
    update: (delivery: StoredDelivery): void => {
      updateDelivery(outbox, delivery);
      publish(delivery);
    },
    listByState: (state: DeliveryStateKind, recipient?: SeatName): readonly StoredDelivery[] =>
      listWhere(
        outbox,
        (row) => row.state === state && (recipient === undefined || row.recipient === recipient),
      ),
    listForRecipient: (recipient: SeatName): readonly StoredDelivery[] =>
      listWhere(outbox, (row) => row.recipient === recipient),
    channelPacingOf: (recipient: SeatName): ChannelPacing => channelPacingOf(outbox, recipient),
    claimedOrdinals: (path: string, normalizedHash: string): readonly number[] =>
      claimedOrdinalsOf(outbox, path, normalizedHash),
    prune: (overBy: WallMs, limit: number): number => prune(outbox, { by: overBy, limit }),
    transaction: <Outcome>(run: () => Outcome): Outcome =>
      changes.transaction(() => runInTransaction(outbox, run)),
  };
}
