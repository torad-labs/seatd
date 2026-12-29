import { DELIVERY_CHECKS, DELIVERY_STATES } from "@seatd/protocol/verb-results-messaging";
import type {
  DeliveryClaim,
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

const HOLD_REASONS: readonly HoldReason[] = ["modal-held", "modal-probe-failed"];
const DELIVERY_CHOICES = ["terminal", "channel"] as const;
const FAILURE_KINDS: readonly StoredFailureKind[] = [
  "draft-in-input",
  "draft-in-composer",
  "screen-holds-text",
  "input-hidden",
  "input-not-shown",
  "launcher-not-asking",
];

/** A row's cell that holds one of the words this build knows, named as an error calls it. */
interface MemberCell<Value extends string | null, Member extends string> {
  readonly name: string;
  readonly value: Value;
  readonly members: readonly Member[];
}

/** The word in the cell. One outside the migration's set fails loudly. */
function readMember<Member extends string>(row: DeliveryRow, cell: MemberCell<string, Member>): Member {
  const found = cell.members.find((member) => member === cell.value);
  if (found === undefined) {
    throw new Error(`delivery ${row.messageId} has an unknown ${cell.name}: ${cell.value}`);
  }
  return found;
}

function readOptionalMember<Member extends string>(
  row: DeliveryRow,
  cell: MemberCell<string | null, Member>,
): Member | undefined {
  const { value } = cell;
  if (value === null) {
    return undefined;
  }
  return readMember(row, { ...cell, value });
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
    delivery: readOptionalMember(row, {
      name: "delivery choice",
      value: row.delivery,
      members: DELIVERY_CHOICES,
    }),
    nativeSessionId: row.nativeSessionId ?? undefined,
    state: readMember(row, { name: "state", value: row.state, members: DELIVERY_STATES }),
    attempts: row.attempts,
    failureReason: row.failureReason ?? undefined,
    ...(row.failureKind !== null && {
      failureKind: readMember(row, {
        name: "failure_kind",
        value: row.failureKind,
        members: FAILURE_KINDS,
      }),
    }),
    baselineBytes: row.baselineBytes ?? undefined,
    priorMatches: row.priorMatches,
    enqueuedAt: row.enqueuedAt,
    updatedAt: row.updatedAt,
    screenHash: row.screenHash ?? undefined,
    actuatedAt: row.actuatedAt ?? undefined,
    heldAt: row.heldAt ?? undefined,
    holdReason: readOptionalMember(row, {
      name: "hold_reason",
      value: row.holdReason,
      members: HOLD_REASONS,
    }),
    claim: readClaim(row),
    lastCheck: readOptionalMember(row, {
      name: "last_check",
      value: row.lastCheck,
      members: DELIVERY_CHECKS,
    }),
  };
}

export type { DeliveryRow };
