/** Migration 3, seat declarations (§2.1). Appended to `SEATD_MIGRATIONS` by the lead. */
export const DECLARATIONS_MIGRATION_SQL = `
CREATE TABLE seat_declarations (
  seat               TEXT PRIMARY KEY,
  provider           TEXT NOT NULL,
  work_dir           TEXT NOT NULL,
  model              TEXT,
  effort             TEXT NOT NULL DEFAULT 'high',
  extra_args         TEXT NOT NULL DEFAULT '[]',
  harness_session_id TEXT,
  endpoint           TEXT,
  declared_at        INTEGER NOT NULL,
  updated_at         INTEGER NOT NULL
);
`;

/** Existing declarations retain their previous ambient environment until a caller supplies overrides. */
export const DECLARATION_ENV_MIGRATION_SQL = "ALTER TABLE seat_declarations ADD COLUMN env TEXT";

/**
 * The group a declared seat starts in (28-seat-groups.md). Existing declarations have none, so they start where they
 * always did. `group` alone is an SQL keyword, so the column is `seat_group`.
 */
export const DECLARATION_GROUP_MIGRATION_SQL = "ALTER TABLE seat_declarations ADD COLUMN seat_group TEXT";

/**
 * The work a declared seat is part of, which its list row and status show. Existing declarations have none, and a
 * build from before this migration refuses a store at its schema.
 */
export const DECLARATION_WORK_MIGRATION_SQL = "ALTER TABLE seat_declarations ADD COLUMN work_label TEXT";

/**
 * Migration 35: the marks of the declarations, in an index that holds all of each. The name watch reads them every two
 * seconds, on the daemon's main loop, and the rows lie on thousands of the file's pages, with their environments
 * between them.
 */
export const DECLARATION_MARKS_MIGRATION_SQL =
  "CREATE INDEX seat_declarations_marks ON seat_declarations(seat, work_dir, updated_at)";
