import { HOST_BOOT_ID_MIGRATION_SQL, USER_MANAGER_STOP_MIGRATION_SQL } from "./daemon-run.sqlite.ts";
import {
  DECLARATION_ENV_MIGRATION_SQL,
  DECLARATION_GROUP_MIGRATION_SQL,
  DECLARATION_MARKS_MIGRATION_SQL,
  DECLARATION_WORK_MIGRATION_SQL,
  DECLARATIONS_MIGRATION_SQL,
} from "./declaration-schema.sqlite.ts";
import { DELIVERIES_MIGRATION_SQL } from "./delivery.sqlite.ts";
import {
  CHANNEL_PACING_INDEX_MIGRATION_SQL,
  DELIVERY_CHOICE_MIGRATION_SQL,
  DELIVERY_EPISODE_MIGRATION_SQL,
  DELIVERY_FAILURE_KIND_MIGRATION_SQL,
  DELIVERY_NAMED_KEY_MIGRATION_SQL,
  DELIVERY_SESSION_MIGRATION_SQL,
  NATIVE_TARGET_MIGRATION_SQL,
  OUTBOX_OVER_MIGRATION_SQL,
} from "./delivery-schema.sqlite.ts";
import { SEAT_DONE_KEYS_MIGRATION_SQL, SEAT_DONE_MIGRATION_SQL } from "./done-schema.sqlite.ts";
import {
  EPISODE_CLASSIFICATION_MIGRATION_SQL,
  EPISODE_LEADER_START_MIGRATION_SQL,
  EPISODES_BY_SEAT_MIGRATION_SQL,
  LABEL_MAP_MIGRATION_SQL,
  LINEAGE_NULLABLE_MIGRATION_SQL,
  OPEN_EPISODES_BY_SEAT_MIGRATION_SQL,
  OPEN_LABELS_MIGRATION_SQL,
  PIPE_ORIGIN_MIGRATION_SQL,
} from "./episode-schema.sqlite.ts";
import { JOURNAL_AT_MIGRATION_SQL } from "./journal.sqlite.ts";
import { RECOVERY_SCOPES_MIGRATION_SQL } from "./recovery-scopes.sqlite.ts";
import { RESOURCE_HOLDER_MIGRATION_SQL, RESOURCES_MIGRATION_SQL } from "./seat-isolation.sqlite.ts";
import { SEAT_NAME_PIPE_MIGRATION_SQL, SEAT_NAMES_MIGRATION_SQL } from "./seat-name.sqlite.ts";
import { PENDING_RECOVERY_MIGRATION_SQL, RECOVERY_ATTEMPT_MIGRATION_SQL } from "./seat-recovery.sqlite.ts";
import { SESSION_BINDING_MIGRATION_SQL } from "./session-binding.sqlite.ts";
import { TURN_INBOX_MIGRATION_SQL } from "./turn-inbox.sqlite.ts";
import { WORKSPACES_MIGRATION_SQL } from "./workspace.sqlite.ts";

/**
 * Migration 1, the schema the daemon first shipped with: the runs, the episodes and their lineage, the
 * claim tables the gym now keeps, and the journal, in one string because it shipped as one.
 */
const FIRST_SCHEMA_SQL = `
  CREATE TABLE daemon_runs (
    id          INTEGER PRIMARY KEY,
    pid         INTEGER NOT NULL,
    started_at  INTEGER NOT NULL,
    ended_at    INTEGER,
    end_kind    TEXT CHECK (end_kind IN ('graceful'))
  );

  CREATE TABLE episodes (
    id               INTEGER PRIMARY KEY,
    daemon_run_id    INTEGER NOT NULL REFERENCES daemon_runs(id),
    seat             TEXT NOT NULL,
    label            TEXT,
    provider         TEXT NOT NULL,
    pid              INTEGER,
    scope            TEXT,
    started_at       INTEGER NOT NULL,
    ended_at         INTEGER,
    end_reason       TEXT CHECK (end_reason IN
      ('natural', 'signaled', 'killed', 'spawn_failed', 'fault_truncated', 'daemon_shutdown')),
    exit_code        INTEGER,
    exit_signal      TEXT,
    truncation_cause TEXT
  );
  CREATE INDEX episodes_open ON episodes(id) WHERE end_reason IS NULL;
  CREATE UNIQUE INDEX episodes_label ON episodes(label) WHERE label IS NOT NULL;

  CREATE TABLE policy_lineage (
    episode_id  INTEGER PRIMARY KEY REFERENCES episodes(id),
    model_id    TEXT NOT NULL,
    base_sha    TEXT NOT NULL,
    gate_hash   TEXT NOT NULL,
    rules_hash  TEXT NOT NULL,
    seatd_hash  TEXT NOT NULL,
    seed        TEXT NOT NULL
  );

  CREATE TABLE claim_windows (
    window_id   TEXT PRIMARY KEY,
    episode_id  INTEGER NOT NULL REFERENCES episodes(id),
    opened_at   INTEGER NOT NULL,
    closed_at   INTEGER,
    receipt     TEXT
  );

  CREATE TABLE claims (
    seq         INTEGER PRIMARY KEY,
    window_id   TEXT NOT NULL REFERENCES claim_windows(window_id),
    ordinal     INTEGER NOT NULL,
    at          INTEGER NOT NULL,
    done        INTEGER,
    correct     INTEGER,
    blocked     INTEGER,
    UNIQUE (window_id, ordinal)
  );

  CREATE TABLE journal (
    seq          INTEGER PRIMARY KEY,
    at           INTEGER NOT NULL,
    kind         TEXT NOT NULL,
    seat         TEXT,
    episode_id   INTEGER REFERENCES episodes(id),
    body         TEXT NOT NULL
  );
  CREATE INDEX journal_episode ON journal(episode_id);
  `;

/**
 * The schema of `seatd.db`, one SQL string per migration (08-repositories-and-storage.md, "Schema").
 * Migration N is at index N - 1, and `PRAGMA user_version` records the last one applied. A shipped
 * migration is never edited: a change to the schema is a new string at the end. Each string after the
 * first lives beside the sqlite repository that reads its tables, so a table and its only reader change
 * together, and a block that stores data appends its migration here by one line.
 */
export const SEATD_MIGRATIONS: readonly string[] = [
  FIRST_SCHEMA_SQL,
  LINEAGE_NULLABLE_MIGRATION_SQL,
  DECLARATIONS_MIGRATION_SQL,
  DELIVERIES_MIGRATION_SQL,
  OPEN_LABELS_MIGRATION_SQL,
  LABEL_MAP_MIGRATION_SQL,
  USER_MANAGER_STOP_MIGRATION_SQL,
  DECLARATION_ENV_MIGRATION_SQL,
  HOST_BOOT_ID_MIGRATION_SQL,
  PENDING_RECOVERY_MIGRATION_SQL,
  RECOVERY_ATTEMPT_MIGRATION_SQL,
  RECOVERY_SCOPES_MIGRATION_SQL,
  SESSION_BINDING_MIGRATION_SQL,
  WORKSPACES_MIGRATION_SQL,
  DECLARATION_GROUP_MIGRATION_SQL,
  DELIVERY_CHOICE_MIGRATION_SQL,
  NATIVE_TARGET_MIGRATION_SQL,
  CHANNEL_PACING_INDEX_MIGRATION_SQL,
  DECLARATION_WORK_MIGRATION_SQL,
  SEAT_NAMES_MIGRATION_SQL,
  TURN_INBOX_MIGRATION_SQL,
  DELIVERY_EPISODE_MIGRATION_SQL + PIPE_ORIGIN_MIGRATION_SQL,
  RESOURCES_MIGRATION_SQL,
  RESOURCE_HOLDER_MIGRATION_SQL,
  SEAT_DONE_MIGRATION_SQL,
  SEAT_NAME_PIPE_MIGRATION_SQL,
  DELIVERY_SESSION_MIGRATION_SQL,
  DELIVERY_FAILURE_KIND_MIGRATION_SQL,
  DELIVERY_NAMED_KEY_MIGRATION_SQL,
  SEAT_DONE_KEYS_MIGRATION_SQL,
  EPISODE_CLASSIFICATION_MIGRATION_SQL,
  OPEN_EPISODES_BY_SEAT_MIGRATION_SQL,
  EPISODE_LEADER_START_MIGRATION_SQL,
  EPISODES_BY_SEAT_MIGRATION_SQL,
  DECLARATION_MARKS_MIGRATION_SQL,
  JOURNAL_AT_MIGRATION_SQL + OUTBOX_OVER_MIGRATION_SQL,
  "CREATE TABLE pipe_launchers (seat TEXT PRIMARY KEY, binding TEXT NOT NULL);",
  `ALTER TABLE turn_inbox ADD COLUMN sender_peer TEXT;
    CREATE INDEX pipe_launchers_child ON pipe_launchers(json_extract(binding, '$.childPid'));
    CREATE INDEX pipe_launchers_parent ON pipe_launchers(json_extract(binding, '$.launcherPid'));`,
];
