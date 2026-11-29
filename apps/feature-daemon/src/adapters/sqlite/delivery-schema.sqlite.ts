/** Existing rows retain terminal delivery; later route choices are persisted before enqueue returns. */
export const DELIVERY_CHOICE_MIGRATION_SQL =
  "ALTER TABLE message_outbox ADD COLUMN delivery TEXT CHECK (delivery IN ('terminal', 'channel'));\nUPDATE message_outbox SET delivery = 'terminal' WHERE delivery IS NULL;";

/** The exact native peer session a row must confirm against, retained across a daemon restart. */
export const NATIVE_TARGET_MIGRATION_SQL = "ALTER TABLE message_outbox ADD COLUMN native_session_id TEXT;";

/** Bound native pacing lookups to one recipient/state range, ordered by actual receipt time. */
export const CHANNEL_PACING_INDEX_MIGRATION_SQL =
  "CREATE INDEX outbox_channel_pacing ON message_outbox(recipient, state, updated_at) WHERE delivery = 'channel';";
