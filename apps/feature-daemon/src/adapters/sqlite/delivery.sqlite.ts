import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import type {
  DeliveryCheck,
  DeliveryClaim,
  DeliveryStateKind,
  HoldReason,
  StoredDelivery,
} from "#features/messaging/delivery.types.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createChannelPacingQuery } from "./delivery-pacing.sqlite.ts";
import { readSeatName } from "./row-values.policy.ts";

const FIELDS = [
  ["message_id", "messageId"],
  ["sender", "sender"],
  ["recipient", "recipient"],
  ["text", "text"],
  ["normalized_hash", "normalizedHash"],
  ["idempotency_key", "idempotencyKey"],
  ["delivery", "delivery"],
  ["native_session_id", "nativeSessionId"],
  ["state", "state"],
  ["attempts", "attempts"],
  ["failure_reason", "failureReason"],
  ["baseline_bytes", "baselineBytes"],
  ["prior_matches", "priorMatches"],
  ["enqueued_at", "enqueuedAt"],
  ["updated_at", "updatedAt"],
  ["screen_hash", "screenHash"],
  ["actuated_at", "actuatedAt"],
  ["held_at", "heldAt"],
  ["hold_reason", "holdReason"],
  ["claim_path", "claimPath"],
  ["claim_ordinal", "claimOrdinal"],
  ["last_check", "lastCheck"],
] as const;

function selectionOf(column: string, alias: string): string {
  if (column === alias) {
    return column;
  }
  return `${column} AS ${alias}`;
}

const SELECT_LIST = FIELDS.map(([column, alias]) => selectionOf(column, alias)).join(", ");
const INSERT_SQL = `INSERT INTO message_outbox (${FIELDS.map(([column]) => column).join(", ")}) VALUES (${FIELDS.map(() => "?").join(", ")})`;
const UPDATE_SQL = `UPDATE message_outbox SET ${FIELDS.slice(1)
  .map(([column]) => `${column} = ?`)
  .join(", ")} WHERE message_id = ?`;

interface DeliveryRow {
  readonly messageId: string;
  readonly sender: string;
  readonly recipient: string;
  readonly text: string;
  readonly normalizedHash: string;
  readonly idempotencyKey: string | null;
  readonly delivery: string | null;
  readonly nativeSessionId: string | null;
  readonly state: string;
  readonly attempts: number;
  readonly failureReason: string | null;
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

function readClaim(row: DeliveryRow): DeliveryClaim | undefined {
  if (row.claimPath === null || row.claimOrdinal === null) {
    return undefined;
  }
  return { path: row.claimPath, ordinal: row.claimOrdinal };
}

function toDelivery(row: DeliveryRow): StoredDelivery {
  return {
    messageId: row.messageId,
    sender: row.sender,
    recipient: readSeatName(row.recipient),
    text: row.text,
    normalizedHash: row.normalizedHash,
    idempotencyKey: row.idempotencyKey ?? undefined,
    delivery: readDeliveryChoice(row),
    nativeSessionId: row.nativeSessionId ?? undefined,
    state: readState(row),
    attempts: row.attempts,
    failureReason: row.failureReason ?? undefined,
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

function toValues(delivery: StoredDelivery): SQLQueryBindings[] {
  return [
    delivery.messageId,
    delivery.sender,
    delivery.recipient,
    delivery.text,
    delivery.normalizedHash,
    delivery.idempotencyKey ?? null,
    delivery.delivery ?? null,
    delivery.nativeSessionId ?? null,
    delivery.state,
    delivery.attempts,
    delivery.failureReason ?? null,
    delivery.baselineBytes ?? null,
    delivery.priorMatches,
    delivery.enqueuedAt,
    delivery.updatedAt,
    delivery.screenHash ?? null,
    delivery.actuatedAt ?? null,
    delivery.heldAt ?? null,
    delivery.holdReason ?? null,
    delivery.claim?.path ?? null,
    delivery.claim?.ordinal ?? null,
    delivery.lastCheck ?? null,
  ];
}

interface DeliveryStatements {
  readonly insertStmt: Statement<Record<string, never>, SQLQueryBindings[]>;
  readonly updateStmt: Statement<Record<string, never>, SQLQueryBindings[]>;
  readonly selectById: Statement<DeliveryRow, [string]>;
  readonly selectByIdempotency: Statement<DeliveryRow, [string, string]>;
  readonly selectByState: Statement<DeliveryRow, [string]>;
  readonly selectForRecipient: Statement<DeliveryRow, [string]>;
  readonly selectClaims: Statement<{ readonly ordinal: number }, [string, string]>;
}

function prepareStatements(database: Database): DeliveryStatements {
  return {
    insertStmt: database.query<Record<string, never>, SQLQueryBindings[]>(INSERT_SQL),
    updateStmt: database.query<Record<string, never>, SQLQueryBindings[]>(UPDATE_SQL),
    selectById: database.query<DeliveryRow, [string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE message_id = ?`,
    ),
    selectByIdempotency: database.query<DeliveryRow, [string, string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE recipient = ? AND idempotency_key = ?`,
    ),
    // rowid breaks wall-millisecond ties in enqueue order. Updating a row keeps its rowid, so a later
    // attempt never moves the delivery behind messages that were enqueued after it.
    selectByState: database.query<DeliveryRow, [string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE state = ? ORDER BY enqueued_at ASC, rowid ASC`,
    ),
    selectForRecipient: database.query<DeliveryRow, [string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE recipient = ? ORDER BY enqueued_at ASC, rowid ASC`,
    ),
    selectClaims: database.query<{ readonly ordinal: number }, [string, string]>(
      "SELECT claim_ordinal AS ordinal FROM message_outbox WHERE claim_path = ? AND normalized_hash = ?",
    ),
  };
}

/**
 * Outbox schema, appended to SEATD_MIGRATIONS (15-fleet-commands.md §4.1).
 * screen_hash, actuated_at, held_at, hold_reason, claim_path and claim_ordinal preserve restart driver state.
 * hold_reason is why a held row gives up (§4.5); last_check retains the pending confirmation reason (§4.4).
 * baseline_bytes is NULL for an unknown transcript baseline, never the empty 0.
 * delivery and native_session_id arrive in later migrations (29-native-messaging.md).
 */
export const DELIVERIES_MIGRATION_SQL = `
  CREATE TABLE message_outbox (
    message_id      TEXT PRIMARY KEY,
    sender          TEXT NOT NULL,
    recipient       TEXT NOT NULL,
    text            TEXT NOT NULL,
    normalized_hash TEXT NOT NULL,
    idempotency_key TEXT,
    state           TEXT NOT NULL CHECK (state IN
                      ('queued','actuating','actuated','confirmed','unverifiable','failed')),
    attempts        INTEGER NOT NULL DEFAULT 0,
    failure_reason  TEXT,
    baseline_bytes  INTEGER,
    prior_matches   INTEGER NOT NULL DEFAULT 0,
    enqueued_at     INTEGER NOT NULL,
    updated_at      INTEGER NOT NULL,
    screen_hash     INTEGER,
    actuated_at     INTEGER,
    held_at         INTEGER,
    hold_reason     TEXT CHECK (hold_reason IN ('modal-held','modal-probe-failed')),
    claim_path      TEXT,
    claim_ordinal   INTEGER,
    last_check      TEXT CHECK (last_check IN
                      ('transcript-missing','transcript-unreadable','no-new-match','claims-unreadable')),
    CHECK ((claim_path IS NULL) = (claim_ordinal IS NULL)),
    UNIQUE (recipient, idempotency_key)
  );
  CREATE INDEX outbox_recipient ON message_outbox(recipient);
  CREATE INDEX outbox_state ON message_outbox(state);
  CREATE INDEX outbox_claim ON message_outbox(claim_path, normalized_hash) WHERE claim_path IS NOT NULL;
`;

/** The outbox in seatd.db (15-fleet-commands.md §4.1). */
export function createDeliveryRepositorySqlite(options: { readonly database: Database }): DeliveryRepository {
  const { database } = options;
  const {
    insertStmt,
    updateStmt,
    selectById,
    selectByIdempotency,
    selectByState,
    selectForRecipient,
    selectClaims,
  } = prepareStatements(database);

  return {
    insert: (delivery: StoredDelivery): void => {
      insertStmt.run(...toValues(delivery));
    },

    get: (messageId: string): StoredDelivery | undefined => {
      const row = selectById.get(messageId);
      if (row === null) {
        return undefined;
      }
      return toDelivery(row);
    },

    findByIdempotency: (recipient: SeatName, key: string): StoredDelivery | undefined => {
      const row = selectByIdempotency.get(recipient, key);
      if (row === null) {
        return undefined;
      }
      return toDelivery(row);
    },

    update: (delivery: StoredDelivery): void => {
      const written = updateStmt.run(...toValues(delivery).slice(1), delivery.messageId);
      if (written.changes !== 1) {
        throw new Error(`delivery ${delivery.messageId} is not stored`);
      }
    },

    listByState: (state: DeliveryStateKind): readonly StoredDelivery[] =>
      selectByState.all(state).map(toDelivery),

    listForRecipient: (recipient: SeatName): readonly StoredDelivery[] =>
      selectForRecipient.all(recipient).map(toDelivery),

    channelPacingOf: createChannelPacingQuery(database),

    claimedOrdinals: (path: string, normalizedHash: string): readonly number[] =>
      selectClaims.all(path, normalizedHash).map((row) => row.ordinal),

    // IMMEDIATE takes the write lock before the first read: dedup, baseline and insert cannot interleave
    // with another enqueue. Nested transactions become savepoints inside that same atomic operation.
    transaction: <Outcome>(run: () => Outcome): Outcome => database.transaction(run).immediate(),
  };
}
