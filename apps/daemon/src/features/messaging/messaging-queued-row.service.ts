import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { DeliveryTargetOptions } from "./delivery.repository.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import type { Baseline } from "./messaging-transcript.service.ts";

/** A message as the outbox takes it (docs/cli-reference.md §4.1): who sends it, to whom, and how it travels. */
interface EnqueueInput extends DeliveryTargetOptions {
  readonly recipient: SeatName;
  readonly sender: string;
  readonly stamped: string;
  readonly delivery: "terminal" | "channel";
  readonly idempotencyKey: string | undefined;
}

/**
 * What a new row is made from besides the message: its id, its match text, its baseline, the time, and the session
 * it is sent to as the daemon takes it (`SubmitPort.sessionOf`), the one session its turn may reach.
 */
interface RowSeed {
  readonly messageId: string;
  readonly normalized: string;
  readonly baseline: Baseline | undefined;
  readonly now: number;
  readonly session: EpisodeId | undefined;
}

/** The row a message is queued as. */
function queuedRow(input: EnqueueInput, seed: RowSeed): StoredDelivery {
  return {
    messageId: seed.messageId,
    sender: input.sender,
    recipient: input.recipient,
    recipientEpisode: input.recipientEpisode,
    ...(input.isManaged === true && { isManaged: true }),
    ...(input.isNamedKey === true && { isNamedKey: true }),
    ...(seed.session !== undefined && { recipientSession: seed.session }),
    text: input.stamped,
    delivery: input.delivery,
    normalizedHash: seed.normalized,
    idempotencyKey: input.idempotencyKey,
    state: "queued",
    attempts: 0,
    failureReason: undefined,
    baselineBytes: seed.baseline?.baselineBytes,
    priorMatches: seed.baseline?.priorMatches ?? 0,
    enqueuedAt: seed.now,
    updatedAt: seed.now,
    screenHash: undefined,
    actuatedAt: undefined,
  };
}

export type { EnqueueInput };
export { queuedRow };
