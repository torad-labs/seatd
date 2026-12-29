import { seatNamed } from "#kernel/_seat-names.ts";
import type { DeliveryRepository } from "./delivery.repository.ts";
import type { StoredDelivery } from "./delivery.types.ts";

export type CreateRepository = () => DeliveryRepository;

export interface DeliveryOptions {
  readonly idempotencyKey?: string;
  readonly state?: StoredDelivery["state"];
  readonly enqueuedAt?: number;
}

export function deliveryFor(
  messageId: string,
  recipient: string,
  options: DeliveryOptions = {},
): StoredDelivery {
  const { idempotencyKey, state = "queued", enqueuedAt = 1000 } = options;
  return {
    messageId,
    sender: "host",
    recipient: seatNamed(recipient),
    text: "host: hello",
    normalizedHash: "host: hello",
    idempotencyKey,
    state,
    attempts: 0,
    failureReason: undefined,
    baselineBytes: 10,
    priorMatches: 0,
    enqueuedAt,
    updatedAt: enqueuedAt,
    screenHash: undefined,
    actuatedAt: undefined,
  };
}

export interface ConfirmedClaim {
  readonly id: string;
  readonly path: string;
  readonly text: string;
  readonly ordinal: number;
}

/** A confirmed delivery that claims one ordinal of one text on one transcript file. */
export function confirmedOn(claim: ConfirmedClaim): StoredDelivery {
  return {
    ...deliveryFor(claim.id, "builder-a", { state: "confirmed" }),
    normalizedHash: claim.text,
    claim: { path: claim.path, ordinal: claim.ordinal },
  };
}
