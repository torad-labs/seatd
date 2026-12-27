import { Database } from "bun:sqlite";
import { DELIVERY_SESSION_MIGRATION_SQL } from "./delivery-schema.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";

/** A seatd at this schema stored no session on a message: migration 27 gave it one. */
const BEFORE_DELIVERY_SESSIONS: number = SEATD_MIGRATIONS.indexOf(DELIVERY_SESSION_MIGRATION_SQL);
const SEAT_PID = 4243;

/**
 * A channel message a seatd at schema 26 held `actuating` for its seat's inbox, and the seat's one open episode,
 * begun before the message was sent.
 */
interface HeldChannelRow {
  readonly messageId: string;
  readonly seat: string;
  readonly text: string;
  readonly episode: number;
  readonly startedAt: number;
  readonly enqueuedAt: number;
  readonly heldAt: number;
}

/** Writes `path` as a seatd at schema 26 left it, holding `row`, for this build to open and upgrade. */
function writeHeldChannelStore(path: string, row: HeldChannelRow): void {
  const older = new Database(path, { create: true, strict: true });
  try {
    older.run("PRAGMA journal_mode = WAL");
    older.run("PRAGMA foreign_keys = ON");
    older.transaction(() => {
      for (const migration of SEATD_MIGRATIONS.slice(0, BEFORE_DELIVERY_SESSIONS)) {
        older.run(migration);
      }
      older.run(`PRAGMA user_version = ${BEFORE_DELIVERY_SESSIONS}`);
      older.run("INSERT INTO daemon_runs (id, pid, started_at) VALUES (1, 4242, 0)");
      older
        .query(
          "INSERT INTO episodes (id, daemon_run_id, seat, provider, pid, started_at) VALUES (?, 1, ?, '/usr/bin/claude', ?, ?)",
        )
        .run(row.episode, row.seat, SEAT_PID, row.startedAt);
      older
        .query(
          "INSERT INTO message_outbox (message_id, sender, recipient, text, normalized_hash, state, enqueued_at, updated_at, held_at, delivery) VALUES (?, 'research', ?, ?, ?, 'actuating', ?, ?, ?, 'channel')",
        )
        .run(row.messageId, row.seat, row.text, row.messageId, row.enqueuedAt, row.heldAt, row.heldAt);
    })();
  } finally {
    older.close();
  }
}

export type { HeldChannelRow };
export { writeHeldChannelStore };
