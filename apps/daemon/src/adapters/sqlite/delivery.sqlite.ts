import type { Database, SQLQueryBindings, Statement } from "bun:sqlite";
import type {
  DeliveryFact,
  DeliveryRepository,
  DeliveryTargetOptions,
} from "#features/messaging/delivery.repository.ts";
import type { DeliveryStateKind, StoredDelivery, WallMs } from "#features/messaging/delivery.types.ts";
import { CommittedChanges } from "#kernel/committed-changes.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createChannelPacingQuery } from "./delivery-pacing.sqlite.ts";
import { type DeliveryRow, toDelivery } from "./delivery-row.policy.ts";
import { UNKEYED_OVER_SQL } from "./delivery-schema.sqlite.ts";

const FIELDS = [
  ["message_id", "messageId"],
  ["sender", "sender"],
  ["recipient", "recipient"],
  ["recipient_episode", "recipientEpisode"],
  ["episode_key", "episodeKey"],
  ["named_key", "namedKey"],
  ["managed", "managed"],
  ["recipient_session", "recipientSession"],
  ["text", "text"],
  ["normalized_hash", "normalizedHash"],
  ["idempotency_key", "idempotencyKey"],
  ["delivery", "delivery"],
  ["native_session_id", "nativeSessionId"],
  ["state", "state"],
  ["attempts", "attempts"],
  ["failure_reason", "failureReason"],
  ["failure_kind", "failureKind"],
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

function failureOf(delivery: StoredDelivery): readonly [string | null, string | null] {
  return [delivery.failureReason ?? null, delivery.failureKind ?? null];
}

function keyColumnsOf(delivery: StoredDelivery): readonly [string | null, string | null, string | null] {
  const key = delivery.idempotencyKey;
  if (key === undefined) {
    return [null, null, null];
  }
  if (delivery.recipientEpisode === undefined) {
    return [key, null, null];
  }
  if (delivery.isNamedKey === true) {
    return [null, null, key];
  }
  return [null, key, null];
}

function toValues(delivery: StoredDelivery): SQLQueryBindings[] {
  const [nameKey, episodeKey, namedKey] = keyColumnsOf(delivery);
  return [
    delivery.messageId,
    delivery.sender,
    delivery.recipient,
    delivery.recipientEpisode ?? null,
    episodeKey,
    namedKey,
    Number(delivery.isManaged === true),
    delivery.recipientSession ?? null,
    delivery.text,
    delivery.normalizedHash,
    nameKey,
    delivery.delivery ?? null,
    delivery.nativeSessionId ?? null,
    delivery.state,
    delivery.attempts,
    ...failureOf(delivery),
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
  readonly selectByNamedKey: Statement<DeliveryRow, [string, string]>;
  readonly selectByEpisode: Statement<DeliveryRow, [string, number, string]>;
  readonly selectManaged: Statement<DeliveryRow, [number, string]>;
  readonly selectLegacy: Statement<{ messageId: string }, [string, string]>;
  readonly selectForSeatState: Statement<DeliveryRow, [string, string]>;
  readonly selectByState: Statement<DeliveryRow, [string]>;
  readonly selectForRecipient: Statement<DeliveryRow, [string]>;
  readonly selectClaims: Statement<{ readonly ordinal: number }, [string, string]>;
  readonly deleteOver: Statement<Record<string, never>, [number, number]>;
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
    selectByNamedKey: database.query<DeliveryRow, [string, string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE recipient = ? AND named_key = ?`,
    ),
    selectByEpisode: database.query<DeliveryRow, [string, number, string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE recipient = ? AND recipient_episode = ? AND managed = 0 AND episode_key = ?`,
    ),
    selectManaged: database.query<DeliveryRow, [number, string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE recipient_episode = ? AND managed = 1 AND episode_key = ?`,
    ),
    selectLegacy: database.query<{ messageId: string }, [string, string]>(
      "SELECT message_id AS messageId FROM message_outbox WHERE recipient = ? AND idempotency_key = ? AND legacy_key = 1",
    ),
    // rowid breaks wall-millisecond ties in enqueue order. Updating a row keeps its rowid, so a later
    // attempt never moves the delivery behind messages that were enqueued after it.
    selectForSeatState: database.query<DeliveryRow, [string, string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE state = ? AND recipient = ? ORDER BY enqueued_at ASC, rowid ASC`,
    ),
    selectByState: database.query<DeliveryRow, [string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE state = ? ORDER BY enqueued_at ASC, rowid ASC`,
    ),
    selectForRecipient: database.query<DeliveryRow, [string]>(
      `SELECT ${SELECT_LIST} FROM message_outbox WHERE recipient = ? ORDER BY enqueued_at ASC, rowid ASC`,
    ),
    selectClaims: database.query<{ readonly ordinal: number }, [string, string]>(
      "SELECT claim_ordinal AS ordinal FROM message_outbox WHERE claim_path = ? AND normalized_hash = ?",
    ),
    deleteOver: database.query<Record<string, never>, [number, number]>(
      `DELETE FROM message_outbox WHERE message_id IN (SELECT message_id FROM message_outbox INDEXED BY outbox_unkeyed_over WHERE ${UNKEYED_OVER_SQL} AND updated_at <= ? AND normalized_hash NOT IN (SELECT normalized_hash FROM message_outbox WHERE state IN ('queued','actuating','actuated')) ORDER BY updated_at LIMIT ?)`,
    ),
  };
}

/**
 * Outbox schema, appended to SEATD_MIGRATIONS (docs/cli-reference.md §4.1).
 * screen_hash, actuated_at, held_at, hold_reason, claim_path and claim_ordinal preserve restart driver state.
 * hold_reason is why a held row gives up (§4.5); last_check retains the pending confirmation reason (§4.4).
 * baseline_bytes is NULL for an unknown transcript baseline, never the empty 0.
 * delivery and native_session_id arrive in later migrations (29-native-messaging.md).
 */
const DELIVERIES_MIGRATION_SQL = `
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

function optionalDelivery(row: DeliveryRow | null): StoredDelivery | undefined {
  if (row !== null) {
    return toDelivery(row);
  }
}

function deliveryChanges(sql: DeliveryStatements): {
  changes: CommittedChanges<DeliveryFact>;
  insert: DeliveryRepository["insert"];
  update: DeliveryRepository["update"];
  nextChange: DeliveryRepository["nextChange"];
} {
  const changes = new CommittedChanges<DeliveryFact>();
  function publish({ messageId, state }: StoredDelivery): void {
    changes.publish(messageId, { messageId, state });
  }
  return {
    changes,
    insert: (delivery: StoredDelivery): void => {
      sql.insertStmt.run(...toValues(delivery));
      publish(delivery);
    },

    update: (delivery: StoredDelivery): void => {
      const written = sql.updateStmt.run(...toValues(delivery).slice(1), delivery.messageId);
      if (written.changes !== 1) {
        throw new Error(`delivery ${delivery.messageId} is not stored`);
      }
      publish(delivery);
    },

    nextChange: (id: string, signal: AbortSignal) => changes.next(id, signal),
  };
}

/** The outbox in seatd.db (docs/cli-reference.md §4.1). */
export { DELIVERIES_MIGRATION_SQL };
export function createDeliveryRepositorySqlite(options: { readonly database: Database }): DeliveryRepository {
  const { database } = options;
  const sql = prepareStatements(database);
  function findManaged(episode: EpisodeId, key: string): StoredDelivery | undefined {
    return optionalDelivery(sql.selectManaged.get(episode, key));
  }

  const { changes, insert, update, nextChange } = deliveryChanges(sql);
  return {
    nextChange,
    insert,
    update,
    get: (messageId: string): StoredDelivery | undefined => optionalDelivery(sql.selectById.get(messageId)),

    findManaged,
    findByIdempotency: (
      recipient: SeatName,
      key: string,
      target?: DeliveryTargetOptions,
    ): StoredDelivery | undefined => {
      if (target?.recipientEpisode === undefined || target.isNamedKey === true) {
        return optionalDelivery(
          sql.selectByIdempotency.get(recipient, key) ?? sql.selectByNamedKey.get(recipient, key),
        );
      }
      if (target.isManaged === true) {
        return findManaged(target.recipientEpisode, key);
      }
      return optionalDelivery(sql.selectByEpisode.get(recipient, target.recipientEpisode, key));
    },

    legacyMessageId: (recipient: SeatName, key: string): string | undefined =>
      sql.selectLegacy.get(recipient, key)?.messageId,

    listByState: (state: DeliveryStateKind, recipient?: SeatName): readonly StoredDelivery[] => {
      if (recipient === undefined) {
        return sql.selectByState.all(state).map(toDelivery);
      }
      return sql.selectForSeatState.all(state, recipient).map(toDelivery);
    },

    listForRecipient: (recipient: SeatName): readonly StoredDelivery[] =>
      sql.selectForRecipient.all(recipient).map(toDelivery),

    channelPacingOf: createChannelPacingQuery(database),

    claimedOrdinals: (path: string, normalizedHash: string): readonly number[] =>
      sql.selectClaims.all(path, normalizedHash).map((row) => row.ordinal),

    prune: (overBy: WallMs, limit: number): number => sql.deleteOver.run(overBy, limit).changes,

    // IMMEDIATE takes the write lock before the first read: dedup, baseline and insert cannot interleave
    // with another enqueue. Nested transactions become savepoints inside that same atomic operation.
    transaction: <Outcome>(run: () => Outcome): Outcome =>
      changes.transaction(() => database.transaction(run).immediate()),
  };
}
