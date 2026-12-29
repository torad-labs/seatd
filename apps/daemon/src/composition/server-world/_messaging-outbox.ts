import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { MessagingWorld } from "./_messaging-world.ts";

// What the messaging service tests share beside the world: two seats, what the closed loop pasted, a
// seat's frame hash, and an outbox on a disk that can fail.

export const builderA = seatNamed("builder-a");
export const builderB = seatNamed("builder-b");

/** The texts the closed loop pasted, in the order they landed, each with its seat. */
export function pastes(world: MessagingWorld): string[] {
  return world.pasted.map((paste) => `${paste.seat}: ${paste.text}`);
}

/** The hash of the seat's frame as it stands now. */
export function frameHash(world: MessagingWorld, seat: SeatName): number {
  const frame = world.features.screens.readFrame(seat);
  if (!frame.ok) {
    throw new Error(`${seat} has no screen`);
  }
  return frame.value.hash;
}

/** The faults a disk can be set to: its claims cannot be read, or its row writes fail. */
export interface OutboxFaults {
  hasUnreadableClaims: boolean;
  isRefusingWrites: boolean;
}

export interface OutboxOnDisk {
  readonly outbox: DeliveryRepository;
  readonly faults: OutboxFaults;
}

/**
 * The memory outbox on a disk that can fail, as a locked or full database does: `onWrite` sees each row
 * write first and may throw in its place, and the claim reads fail while `faults.hasUnreadableClaims` is set.
 */
export function outboxOnDisk(onWrite: (row: StoredDelivery) => void = () => undefined): OutboxOnDisk {
  const inner = createDeliveryRepositoryMemory();
  const faults: OutboxFaults = { hasUnreadableClaims: false, isRefusingWrites: false };
  const outbox: DeliveryRepository = {
    ...inner,
    claimedOrdinals: (path: string, normalizedHash: string) => {
      if (faults.hasUnreadableClaims) {
        throw new Error("the outbox cannot list the claims");
      }
      return inner.claimedOrdinals(path, normalizedHash);
    },
    update: (row: StoredDelivery) => {
      if (faults.isRefusingWrites) {
        throw new Error("the outbox cannot be written");
      }
      onWrite(row);
      inner.update(row);
    },
  };
  return { outbox, faults };
}
