/** Existing rows retain terminal delivery; later route choices are persisted before enqueue returns. */
export const DELIVERY_CHOICE_MIGRATION_SQL =
  "ALTER TABLE message_outbox ADD COLUMN delivery TEXT CHECK (delivery IN ('terminal', 'channel'));\nUPDATE message_outbox SET delivery = 'terminal' WHERE delivery IS NULL;";

/** The exact native peer session a row must confirm against, retained across a daemon restart. */
export const NATIVE_TARGET_MIGRATION_SQL = "ALTER TABLE message_outbox ADD COLUMN native_session_id TEXT;";

/** Bound native pacing lookups to one recipient/state range, ordered by actual receipt time. */
export const CHANNEL_PACING_INDEX_MIGRATION_SQL =
  "CREATE INDEX outbox_channel_pacing ON message_outbox(recipient, state, updated_at) WHERE delivery = 'channel';";

// Preserve the existing unique (recipient, idempotency_key) namespace for name-addressed
// sends. Pinned sends use only the episode namespace. Schema 21 kept even an explicit
// seat_<episode> send's key under the seat it resolved to, so legacy_key marks every caller
// key written before this migration: a pinned retry cannot establish the original episode.
// Rows written after it never set legacy_key, so the two new namespaces stay apart.
export const DELIVERY_EPISODE_MIGRATION_SQL = `
  ALTER TABLE message_outbox ADD COLUMN recipient_episode INTEGER CHECK (recipient_episode > 0);
  ALTER TABLE message_outbox ADD COLUMN episode_key TEXT
    CHECK ((recipient_episode IS NULL AND episode_key IS NULL)
        OR (recipient_episode IS NOT NULL AND idempotency_key IS NULL));
  ALTER TABLE message_outbox ADD COLUMN managed INTEGER NOT NULL DEFAULT 0
    CHECK (managed = 0 OR (managed = 1 AND episode_key IS NOT NULL));
  CREATE UNIQUE INDEX outbox_episode_key ON message_outbox(recipient, recipient_episode, episode_key)
    WHERE recipient_episode IS NOT NULL AND managed = 0;
  CREATE UNIQUE INDEX outbox_managed_key ON message_outbox(recipient_episode, episode_key)
    WHERE managed = 1;
  ALTER TABLE message_outbox ADD COLUMN legacy_key INTEGER NOT NULL DEFAULT 0
    CHECK (legacy_key = 0 OR (legacy_key = 1 AND idempotency_key IS NOT NULL AND recipient_episode IS NULL));
  UPDATE message_outbox SET legacy_key = 1 WHERE idempotency_key IS NOT NULL;
`;
