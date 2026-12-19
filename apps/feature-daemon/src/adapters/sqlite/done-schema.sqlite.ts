/**
 * A seat's own Done (docs/architecture.md, "A seat's own Done"): each run's final result, at most one and never
 * replaced, and each run's current work, both keyed by episode so nothing moves to a later run under the same
 * name, and the work id each message carried, keyed by its outbox id, with the key it was accepted under. A run's work
 * cleared by a later input stays, marked cleared, so a refusal can say why. Nothing is deleted when a run ends.
 */
export const SEAT_DONE_MIGRATION_SQL = `CREATE TABLE seat_results (
  episode_id INTEGER PRIMARY KEY,
  seat       TEXT NOT NULL,
  result     TEXT NOT NULL,
  done_at    INTEGER NOT NULL,
  work_id    TEXT
);
CREATE TABLE seat_work (
  episode_id INTEGER PRIMARY KEY,
  work_id    TEXT NOT NULL,
  set_at     INTEGER NOT NULL,
  message_id TEXT NOT NULL,
  is_cleared INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE message_work (
  message_id      TEXT PRIMARY KEY,
  episode_id      INTEGER NOT NULL,
  work_id         TEXT NOT NULL,
  recipient       TEXT,
  idempotency_key TEXT
);
CREATE INDEX message_work_by_key ON message_work (recipient, idempotency_key);`;

/**
 * Name-addressed caller keys accepted for each run (tagged and untagged alike). Keeping keys in their own table
 * lets a folded rename add the new name as an alias without erasing the original accepted address, while
 * `accepted_order` preserves which message was accepted first under a key.
 */
export const SEAT_DONE_KEYS_MIGRATION_SQL = `CREATE TABLE message_keys (
  seq             INTEGER PRIMARY KEY AUTOINCREMENT,
  accepted_order  INTEGER NOT NULL,
  episode_id      INTEGER NOT NULL,
  recipient       TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  message_id      TEXT NOT NULL,
  UNIQUE (recipient, idempotency_key, message_id)
);
CREATE INDEX message_keys_by_key ON message_keys (recipient, idempotency_key, accepted_order, seq);
CREATE INDEX message_keys_by_episode ON message_keys (episode_id);
CREATE INDEX message_keys_by_order ON message_keys (accepted_order);
INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id)
  SELECT COALESCE(o.rowid, mw.rowid), mw.episode_id, mw.recipient, mw.idempotency_key, mw.message_id
  FROM message_work AS mw
  LEFT JOIN message_outbox AS o ON o.message_id = mw.message_id
  WHERE mw.recipient IS NOT NULL AND mw.idempotency_key IS NOT NULL;
INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id)
  SELECT o.rowid, mw.episode_id, o.recipient, mw.idempotency_key, mw.message_id
  FROM message_work AS mw
  JOIN message_outbox AS o ON o.message_id = mw.message_id
  WHERE mw.idempotency_key IS NOT NULL;
INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id)
  SELECT COALESCE(o.rowid, mw.rowid), mw.episode_id, e.seat, mw.idempotency_key, mw.message_id
  FROM message_work AS mw
  JOIN episodes AS e ON e.id = mw.episode_id
  LEFT JOIN message_outbox AS o ON o.message_id = mw.message_id
  WHERE mw.idempotency_key IS NOT NULL;
INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id)
  SELECT COALESCE(o.rowid, mw.rowid), mw.episode_id, sn.name, mw.idempotency_key, mw.message_id
  FROM message_work AS mw
  JOIN seat_names AS sn ON sn.episode_id = mw.episode_id
  LEFT JOIN message_outbox AS o ON o.message_id = mw.message_id
  WHERE mw.idempotency_key IS NOT NULL;
INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id)
  SELECT o.rowid, ep.id, o.recipient, o.idempotency_key, o.message_id
  FROM message_outbox AS o
  JOIN episodes AS ep ON ep.id = COALESCE(
    o.recipient_session,
    (
      SELECT e.id FROM episodes AS e
      WHERE (e.seat = o.recipient OR EXISTS (
        SELECT 1 FROM journal AS j
        WHERE j.kind = 'seat_renamed' AND j.episode_id = e.id AND j.seat = o.recipient
      ))
        AND e.started_at <= o.enqueued_at
        AND (e.ended_at IS NULL OR e.ended_at >= o.enqueued_at)
      ORDER BY e.id DESC LIMIT 1
    )
  )
  WHERE o.recipient_episode IS NULL AND o.idempotency_key IS NOT NULL;
INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id)
  SELECT o.rowid, ep.id, ep.seat, o.idempotency_key, o.message_id
  FROM message_outbox AS o
  JOIN episodes AS ep ON ep.id = COALESCE(
    o.recipient_session,
    (
      SELECT e.id FROM episodes AS e
      WHERE (e.seat = o.recipient OR EXISTS (
        SELECT 1 FROM journal AS j
        WHERE j.kind = 'seat_renamed' AND j.episode_id = e.id AND j.seat = o.recipient
      ))
        AND e.started_at <= o.enqueued_at
        AND (e.ended_at IS NULL OR e.ended_at >= o.enqueued_at)
      ORDER BY e.id DESC LIMIT 1
    )
  )
  WHERE o.recipient_episode IS NULL AND o.idempotency_key IS NOT NULL;
INSERT OR IGNORE INTO message_keys (accepted_order, episode_id, recipient, idempotency_key, message_id)
  SELECT o.rowid, ep.id, sn.name, o.idempotency_key, o.message_id
  FROM message_outbox AS o
  JOIN episodes AS ep ON ep.id = COALESCE(
    o.recipient_session,
    (
      SELECT e.id FROM episodes AS e
      WHERE (e.seat = o.recipient OR EXISTS (
        SELECT 1 FROM journal AS j
        WHERE j.kind = 'seat_renamed' AND j.episode_id = e.id AND j.seat = o.recipient
      ))
        AND e.started_at <= o.enqueued_at
        AND (e.ended_at IS NULL OR e.ended_at >= o.enqueued_at)
      ORDER BY e.id DESC LIMIT 1
    )
  )
  JOIN seat_names AS sn ON sn.episode_id = ep.id
  WHERE o.recipient_episode IS NULL AND o.idempotency_key IS NOT NULL;`;
