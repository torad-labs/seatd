import type {
  DeliveryCheck,
  DeliveryClaim,
  DeliveryStateKind,
  HoldReason,
  StoredDelivery,
  StoredFailureKind,
} from "#features/messaging/delivery.types.ts";
import { mintEpisodeId, readSeatName } from "./row-values.policy.ts";

interface DeliveryRow {
  readonly messageId: string;
  readonly sender: string;
  readonly recipient: string;
  readonly recipientEpisode: number | null;
  readonly managed: number;
  readonly recipientSession: number | null;
  readonly episodeKey: string | null;
  readonly namedKey: string | null;
  readonly text: string;
  readonly normalizedHash: string;
  readonly idempotencyKey: string | null;
  readonly delivery: string | null;
  readonly nativeSessionId: string | null;
  readonly state: string;
  readonly attempts: number;
  readonly failureReason: string | null;
  readonly failureKind: string | null;
  readonly baselineBytes: number | null;
  readonly priorMatches: number;
  readonly enqueuedAt: number;
  readonly updatedAt: number;
  readonly screenHash: number | null;
  readonly actuatedAt: number | null;
  readonly heldAt: number | null;
  readonly holdReason: string | null;
  readonly claimPath: string | null;
  readonly claimOrdinal: number | null;
  readonly lastCheck: string | null;
}

const DELIVERY_STATES: readonly DeliveryStateKind[] = [
  "queued",
  "actuating",
  "actuated",
  "confirmed",
  "unverifiable",
  "failed",
];
const HOLD_REASONS: readonly HoldReason[] = ["modal-held", "modal-probe-failed"];
const DELIVERY_CHECKS: readonly DeliveryCheck[] = [
  "transcript-missing",
  "transcript-unreadable",
  "no-new-match",
  "claims-unreadable",
];
const FAILURE_KINDS: readonly StoredFailureKind[] = [
  "draft-in-input",
  "draft-in-composer",
  "screen-holds-text",
  "input-hidden",
  "input-not-shown",
  "launcher-not-asking",
];

function isDeliveryState(value: string): value is DeliveryStateKind {
  return DELIVERY_STATES.some((state) => state === value);
}

function isHoldReason(value: string): value is HoldReason {
  return HOLD_REASONS.some((reason) => reason === value);
}

function isDeliveryCheck(value: string): value is DeliveryCheck {
  return DELIVERY_CHECKS.some((check) => check === value);
}

// Stored values outside the migration's state set fail loudly.
function readState(row: DeliveryRow): DeliveryStateKind {
  if (!isDeliveryState(row.state)) {
    throw new Error(`delivery ${row.messageId} has an unknown state: ${row.state}`);
  }
  return row.state;
}

function readHoldReason(row: DeliveryRow): HoldReason | undefined {
  if (row.holdReason === null) {
    return undefined;
  }
  if (!isHoldReason(row.holdReason)) {
    throw new Error(`delivery ${row.messageId} has an unknown hold_reason: ${row.holdReason}`);
  }
  return row.holdReason;
}

function readLastCheck(row: DeliveryRow): DeliveryCheck | undefined {
  if (row.lastCheck === null) {
    return undefined;
  }
  if (!isDeliveryCheck(row.lastCheck)) {
    throw new Error(`delivery ${row.messageId} has an unknown last_check: ${row.lastCheck}`);
  }
  return row.lastCheck;
}

function readDeliveryChoice(row: DeliveryRow): "terminal" | "channel" | undefined {
  if (row.delivery === null) {
    return undefined;
  }
  if (row.delivery !== "terminal" && row.delivery !== "channel") {
    throw new Error(`delivery ${row.messageId} has an unknown delivery choice: ${row.delivery}`);
  }
  return row.delivery;
}

function readFailureKind(messageId: string, value: string): StoredFailureKind {
  const found = FAILURE_KINDS.find((kind) => kind === value);
  if (found === undefined) {
    throw new Error(`delivery ${messageId} has an unknown failure_kind: ${value}`);
  }
  return found;
}

function readClaim(row: DeliveryRow): DeliveryClaim | undefined {
  if (row.claimPath === null || row.claimOrdinal === null) {
    return undefined;
  }
  return { path: row.claimPath, ordinal: row.claimOrdinal };
}

export function toDelivery(row: DeliveryRow): StoredDelivery {
  return {
    messageId: row.messageId,
    sender: row.sender,
    recipient: readSeatName(row.recipient),
    ...(row.recipientEpisode !== null && { recipientEpisode: mintEpisodeId(row.recipientEpisode) }),
    ...(row.managed === 1 && { isManaged: true }),
    ...(row.namedKey !== null && { isNamedKey: true }),
    ...(row.recipientSession !== null && { recipientSession: mintEpisodeId(row.recipientSession) }),
    text: row.text,
    normalizedHash: row.normalizedHash,
    idempotencyKey: row.episodeKey ?? row.namedKey ?? row.idempotencyKey ?? undefined,
    delivery: readDeliveryChoice(row),
    nativeSessionId: row.nativeSessionId ?? undefined,
    state: readState(row),
    attempts: row.attempts,
    failureReason: row.failureReason ?? undefined,
    ...(row.failureKind !== null && { failureKind: readFailureKind(row.messageId, row.failureKind) }),
    baselineBytes: row.baselineBytes ?? undefined,
    priorMatches: row.priorMatches,
    enqueuedAt: row.enqueuedAt,
    updatedAt: row.updatedAt,
    screenHash: row.screenHash ?? undefined,
    actuatedAt: row.actuatedAt ?? undefined,
    heldAt: row.heldAt ?? undefined,
    holdReason: readHoldReason(row),
    claim: readClaim(row),
    lastCheck: readLastCheck(row),
  };
}

export type { DeliveryRow };
