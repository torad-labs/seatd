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

// Migration 27: the session a message was sent to when the daemon took it, the episode its pipe process began in
// (pipe_origin, or the episode itself). Every row the next daemon drives again takes one: a row still queued, and
// one held `actuating` for a modal or an inbox. A pinned row takes its pinned episode's session, as one sent now
// does; an unpinned one the session of its seat's newest episode begun before it was enqueued: the last time a
// stored clock reading decides it, so a row that would have reached its session still does.
export const DELIVERY_SESSION_MIGRATION_SQL = `
  ALTER TABLE message_outbox ADD COLUMN recipient_session INTEGER CHECK (recipient_session > 0);
  UPDATE message_outbox SET recipient_session = (
    SELECT COALESCE(pinned.pipe_origin, pinned.id) FROM episodes AS pinned
    WHERE pinned.id = message_outbox.recipient_episode
  ) WHERE (state = 'queued' OR (state = 'actuating' AND held_at IS NOT NULL))
    AND recipient_episode IS NOT NULL;
  UPDATE message_outbox SET recipient_session = (
    SELECT COALESCE(began.pipe_origin, began.id) FROM episodes AS began
    WHERE began.seat = message_outbox.recipient AND began.started_at < message_outbox.enqueued_at
    ORDER BY began.id DESC LIMIT 1
  ) WHERE (state = 'queued' OR (state = 'actuating' AND held_at IS NOT NULL))
    AND recipient_episode IS NULL;
`;

/**
 * The rows whose message is over and that no idempotency key names, so none is sent again and no retry asks for its
 * receipt: the only ones that are ever pruned.
 */
export const UNKEYED_OVER_SQL =
  "state IN ('confirmed','unverifiable','failed') AND idempotency_key IS NULL AND episode_key IS NULL AND named_key IS NULL";

/** Finds the oldest of those rows without reading the outbox through, as its hourly pruning does on the main loop. */
export const OUTBOX_OVER_MIGRATION_SQL = `CREATE INDEX outbox_unkeyed_over ON message_outbox(updated_at) WHERE ${UNKEYED_OVER_SQL};`;

/** Failure kind set where a refusal is made (e.g. `launcher-not-asking`), so callers never parse reason text. */
export const DELIVERY_FAILURE_KIND_MIGRATION_SQL = `
  ALTER TABLE message_outbox ADD COLUMN failure_kind TEXT CHECK (failure_kind IN
    ('draft-in-input','draft-in-composer','screen-holds-text','input-hidden','input-not-shown','launcher-not-asking'));
`;

/**
 * A name-addressed send pinned to its live run (e.g. for `workId`) keeps its caller key here instead of
 * `episode_key`, so it stays in the named namespace and never collides with explicit `seat_<episode>` keys.
 */
export const DELIVERY_NAMED_KEY_MIGRATION_SQL = `
  ALTER TABLE message_outbox ADD COLUMN named_key TEXT
    CHECK (named_key IS NULL OR (recipient_episode IS NOT NULL AND episode_key IS NULL AND managed = 0));
  CREATE UNIQUE INDEX outbox_named_episode_key ON message_outbox(recipient, named_key)
    WHERE named_key IS NOT NULL;
`;
