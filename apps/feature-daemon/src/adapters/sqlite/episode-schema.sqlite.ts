/**
 * Migration 2: the wire parser accepts a partial policy lineage, so every lineage column but the
 * episode key turns nullable. SQLite has no DROP NOT NULL, hence the rebuild. A shipped migration is
 * never edited, so this copies the rows forward instead.
 */
export const LINEAGE_NULLABLE_MIGRATION_SQL = `
  CREATE TABLE policy_lineage_v2 (
    episode_id  INTEGER PRIMARY KEY REFERENCES episodes(id),
    model_id    TEXT,
    base_sha    TEXT,
    gate_hash   TEXT,
    rules_hash  TEXT,
    seatd_hash  TEXT,
    seed        TEXT
  );
  INSERT INTO policy_lineage_v2 (episode_id, model_id, base_sha, gate_hash, rules_hash, seatd_hash, seed)
    SELECT episode_id, model_id, base_sha, gate_hash, rules_hash, seatd_hash, seed FROM policy_lineage;
  DROP TABLE policy_lineage;
  ALTER TABLE policy_lineage_v2 RENAME TO policy_lineage;
  `;

/**
 * Migration 5: an episode label is taken only while an episode holding it is open, as the legacy
 * refuses a label only while its claim window is open and reopens a closed one
 * (`server/ClaimWindowRegistry.kt:133-136`). Migration 1's index kept a label for the life of the
 * file, so a labeled run could never be spawned again under its label. A closed episode keeps its
 * label for the record; only the open ones are unique.
 */
export const OPEN_LABELS_MIGRATION_SQL = `
  DROP INDEX episodes_label;
  CREATE UNIQUE INDEX episodes_label ON episodes(label) WHERE label IS NOT NULL AND end_reason IS NULL;
  `;

/**
 * Migration 6: the episode row carries its one opaque label map, a JSON object of strings, with
 * protocol 1's episode label and lineage mapped in (17-evaluation-layer.md section 1.4). Every row
 * written before it reads as no labels. `policy_lineage` stays, as history, and gets no new rows.
 */
export const LABEL_MAP_MIGRATION_SQL = `
  ALTER TABLE episodes ADD COLUMN labels TEXT NOT NULL DEFAULT '{}';
  `;

/** Migration 22: a pipe's adoption history belongs to its first episode, not its reusable name or PID. */
export const PIPE_ORIGIN_MIGRATION_SQL = `
  ALTER TABLE episodes ADD COLUMN pipe_origin INTEGER REFERENCES episodes(id);
  CREATE INDEX episodes_pipe_origin ON episodes(pipe_origin) WHERE pipe_origin IS NOT NULL;
`;

/** Migration 31: first-class seat classification (`kind`, `ephemeral`, `tags`) persisted on each episode. */
export const EPISODE_CLASSIFICATION_MIGRATION_SQL = `
  ALTER TABLE episodes ADD COLUMN seat_kind TEXT NOT NULL DEFAULT 'interactive' CHECK (seat_kind IN ('interactive', 'worker'));
  ALTER TABLE episodes ADD COLUMN is_ephemeral INTEGER NOT NULL DEFAULT 0 CHECK (is_ephemeral IN (0, 1));
  ALTER TABLE episodes ADD COLUMN seat_tags TEXT NOT NULL DEFAULT '{}';
`;

/**
 * Migration 32: a seat's open episodes are found through an index of the open ones by seat (#112). Migration 1's
 * `episodes_open` is ordered by id alone, so each read of one seat's open episodes, which status reads and the
 * activity sweep make for every seat, walked every open episode in the file.
 */
export const OPEN_EPISODES_BY_SEAT_MIGRATION_SQL = `
  CREATE INDEX episodes_open_seat ON episodes(seat, id) WHERE end_reason IS NULL;
`;

/**
 * Migration 33: the start the host gave the episode's process, beside its pid. A program that moved out of its seat's
 * scope is told by it from a later process of the same pid, when its caller registers it with the next daemon. A row
 * written before it has none.
 */
export const EPISODE_LEADER_START_MIGRATION_SQL = `
  ALTER TABLE episodes ADD COLUMN leader_start TEXT;
`;

/**
 * Migration 34: a seat's latest episode, and a label's, are found through an index of every episode. Without one each
 * lookup read the table back to the episode it was after, and all of it for a seat that never ran, on the daemon's main
 * loop. Once other programs had pushed the file out of memory, that was thousands of reads of a busy disk.
 */
export const EPISODES_BY_SEAT_MIGRATION_SQL = `
  CREATE INDEX episodes_seat ON episodes(seat);
  CREATE INDEX episodes_labeled ON episodes(label) WHERE label IS NOT NULL;
`;
