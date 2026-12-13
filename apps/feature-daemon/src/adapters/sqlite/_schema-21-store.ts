import { Database, type SQLQueryBindings } from "bun:sqlite";
import { SEATD_MIGRATIONS } from "./migrations.ts";

/** Migration 22 gave a delivery its episode, so a store written before it is at 21. */
const BEFORE_DELIVERY_EPISODES = 21;
/** Each store is a file of its own under this folder. */
const TEMPORARY_ROOT = "/tmp/sqlite-schema-21-store";

/** One episode a seatd at schema 21 recorded: its seat, when it began and, once it was over, when it ended. */
interface OldEpisode {
  readonly id: number;
  readonly seat: string;
  readonly startedAt: number;
  readonly endedAt?: number;
}

/**
 * One outbox row a seatd at schema 21 wrote. Its key is under the seat its address resolved to, whether the caller
 * named the seat or wrote `seat_<episode>`: the row kept no episode.
 */
interface OldDelivery {
  readonly messageId: string;
  readonly recipient: string;
  readonly idempotencyKey?: string;
  readonly state: "queued" | "actuated" | "confirmed" | "failed";
  readonly enqueuedAt: number;
  readonly actuatedAt?: number;
}

interface OldStore {
  readonly episodes: readonly OldEpisode[];
  readonly deliveries: readonly OldDelivery[];
}

function episodeCells(run: OldEpisode): SQLQueryBindings[] {
  if (run.endedAt === undefined) {
    return [run.id, run.seat, run.startedAt, null, null];
  }
  return [run.id, run.seat, run.startedAt, run.endedAt, "natural"];
}

function deliveryCells(row: OldDelivery): SQLQueryBindings[] {
  const text = `host: ${row.messageId}`;
  return [
    row.messageId,
    row.recipient,
    text,
    text,
    row.idempotencyKey ?? null,
    row.state,
    row.enqueuedAt,
    row.actuatedAt ?? row.enqueuedAt,
    row.actuatedAt ?? null,
  ];
}

function writeOldStore(path: string, store: OldStore): void {
  const older = new Database(path, { create: true, strict: true });
  try {
    older.run("PRAGMA journal_mode = WAL");
    older.run("PRAGMA foreign_keys = ON");
    older.transaction(() => {
      for (const migration of SEATD_MIGRATIONS.slice(0, BEFORE_DELIVERY_EPISODES)) {
        older.run(migration);
      }
      older.run(`PRAGMA user_version = ${BEFORE_DELIVERY_EPISODES}`);
      older.run("INSERT INTO daemon_runs (id, pid, started_at) VALUES (1, 4242, 0)");
      const episode = older.query<Record<string, never>, SQLQueryBindings[]>(
        "INSERT INTO episodes (id, daemon_run_id, seat, provider, started_at, ended_at, end_reason) VALUES (?, 1, ?, '/usr/bin/claude', ?, ?, ?)",
      );
      for (const run of store.episodes) {
        episode.run(...episodeCells(run));
      }
      const delivery = older.query<Record<string, never>, SQLQueryBindings[]>(
        "INSERT INTO message_outbox (message_id, sender, recipient, text, normalized_hash, idempotency_key, state, enqueued_at, updated_at, actuated_at, delivery) VALUES (?, 'host', ?, ?, ?, ?, ?, ?, ?, ?, 'terminal')",
      );
      for (const row of store.deliveries) {
        delivery.run(...deliveryCells(row));
      }
    })();
  } finally {
    older.close();
  }
}

/** Runs `run` on the path of a `seatd.db` as a seatd at schema 21 left it with `store`, and removes the file after. */
export function withSchema21Store(store: OldStore, run: (path: string) => void): void {
  Bun.spawnSync(["mkdir", "-p", TEMPORARY_ROOT]);
  const path = `${TEMPORARY_ROOT}/seatd-${crypto.randomUUID()}.db`;
  try {
    writeOldStore(path, store);
    run(path);
  } finally {
    Bun.spawnSync(["rm", "-f", path, `${path}-wal`, `${path}-shm`]);
  }
}

export type { OldStore };
