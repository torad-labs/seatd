import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDoneRepositorySqlite } from "./done.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { mintEpisodeId } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

const SCHEMA_28 = 28;
const LIVE_EPISODE_ID = 3;
const TMP_ROOT = "/tmp/sqlite-done-keys-migration";

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

function withDatabaseFile(run: (path: string) => void): void {
  Bun.spawnSync(["mkdir", "-p", TMP_ROOT]);
  const path = `${TMP_ROOT}/seatd-${crypto.randomUUID()}.db`;
  try {
    run(path);
  } finally {
    Bun.spawnSync(["rm", "-f", path, `${path}-wal`, `${path}-shm`]);
  }
}

function seedSchema28Database(path: string): void {
  const database = new Database(path, { create: true, strict: true });
  try {
    for (const sql of SEATD_MIGRATIONS.slice(0, SCHEMA_28)) {
      database.run(sql);
    }
    database.run(`PRAGMA user_version = ${SCHEMA_28}`);
    database.run("INSERT INTO daemon_runs (id, pid, started_at) VALUES (1, 100, 500)");

    // Episode 1: launched as builder-a, renamed and already folded to builder-b before upgrade.
    database.run(
      "INSERT INTO episodes (id, daemon_run_id, seat, provider, started_at, ended_at, end_reason) VALUES (1, 1, 'builder-b', '/usr/bin/claude', 1000, 2000, 'killed')",
    );
    database.run(
      `INSERT INTO journal (seq, at, kind, seat, episode_id, body) VALUES (1, 1200, 'seat_renamed', 'builder-a', 1, '{"from":"builder-a","to":"builder-b"}')`,
    );
    // Tagged message whose message_work.recipient was already overwritten to builder-b while message_outbox kept builder-a.
    database.run(
      `INSERT INTO message_outbox (message_id, sender, recipient, recipient_episode, episode_key, managed, text, normalized_hash, idempotency_key, state, attempts, prior_matches, enqueued_at, updated_at)
       VALUES ('m-tagged-folded', 'host', 'builder-a', 1, 'k-tagged-folded', 0, 'host: hi', 'host: hi', NULL, 'confirmed', 1, 0, 1500, 1550)`,
    );
    database.run(
      "INSERT INTO message_work (message_id, episode_id, work_id, recipient, idempotency_key) VALUES ('m-tagged-folded', 1, 'w-1', 'builder-b', 'k-tagged-folded')",
    );
    // Untagged message sent to builder-a before folding, with NULL recipient_session.
    database.run(
      `INSERT INTO message_outbox (message_id, sender, recipient, recipient_episode, episode_key, managed, recipient_session, text, normalized_hash, idempotency_key, state, attempts, prior_matches, enqueued_at, updated_at)
       VALUES ('m-untagged-folded', 'host', 'builder-a', NULL, NULL, 0, NULL, 'host: plain', 'host: plain', 'k-untagged-folded', 'confirmed', 1, 0, 1600, 1650)`,
    );

    // Episode 2: launched as worker-a, already folded to worker-b, while legacy message_work still holds worker-a.
    database.run(
      "INSERT INTO episodes (id, daemon_run_id, seat, provider, started_at, ended_at, end_reason) VALUES (2, 1, 'worker-b', '/usr/bin/claude', 2100, 2600, 'killed')",
    );
    database.run(
      `INSERT INTO message_outbox (message_id, sender, recipient, recipient_episode, episode_key, managed, text, normalized_hash, idempotency_key, state, attempts, prior_matches, enqueued_at, updated_at)
       VALUES ('m-tagged-legacy', 'host', 'worker-a', 2, 'k-tagged-legacy', 0, 'host: legacy', 'host: legacy', NULL, 'confirmed', 1, 0, 2200, 2250)`,
    );
    database.run(
      "INSERT INTO message_work (message_id, episode_id, work_id, recipient, idempotency_key) VALUES ('m-tagged-legacy', 2, 'w-2', 'worker-a', 'k-tagged-legacy')",
    );

    // Episode 3: still running as live-a at upgrade, with an untagged keyed message; folded to live-b AFTER upgrade.
    database.run(
      "INSERT INTO episodes (id, daemon_run_id, seat, provider, started_at) VALUES (3, 1, 'live-a', '/usr/bin/claude', 3000)",
    );
    database.run(
      `INSERT INTO message_outbox (message_id, sender, recipient, recipient_episode, episode_key, managed, recipient_session, text, normalized_hash, idempotency_key, state, attempts, prior_matches, enqueued_at, updated_at)
       VALUES ('m-untagged-live', 'host', 'live-a', NULL, NULL, 0, 3, 'host: live', 'host: live', 'k-untagged-live', 'confirmed', 1, 0, 3100, 3150)`,
    );
  } finally {
    database.close();
  }
}

describe("schema 28 to 30 upgrade (message_keys backfill)", () => {
  test("backfills tagged and untagged keys for already-folded and folded-after-upgrade runs", () => {
    withDatabaseFile((path) => {
      seedSchema28Database(path);
      using upgraded = openSeatdDatabase({ path });
      const version = upgraded.database
        .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
        .get();
      expect(version?.version).toBe(SEATD_MIGRATIONS.length);

      const done = createDoneRepositorySqlite(upgraded.database);

      // Already-folded tagged key (overwritten in schema 28) is reachable under both original and folded names.
      expect(
        done.messageOfKey({ recipient: seatNamed("builder-a"), idempotencyKey: "k-tagged-folded" }),
      ).toBe("m-tagged-folded");
      expect(
        done.messageOfKey({ recipient: seatNamed("builder-b"), idempotencyKey: "k-tagged-folded" }),
      ).toBe("m-tagged-folded");

      // Already-folded legacy tagged key (message_work still had original name) gains its folded alias.
      expect(done.messageOfKey({ recipient: seatNamed("worker-a"), idempotencyKey: "k-tagged-legacy" })).toBe(
        "m-tagged-legacy",
      );
      expect(done.messageOfKey({ recipient: seatNamed("worker-b"), idempotencyKey: "k-tagged-legacy" })).toBe(
        "m-tagged-legacy",
      );

      // Already-folded untagged key is reachable under both original and folded names.
      expect(
        done.messageOfKey({ recipient: seatNamed("builder-a"), idempotencyKey: "k-untagged-folded" }),
      ).toBe("m-untagged-folded");
      expect(
        done.messageOfKey({ recipient: seatNamed("builder-b"), idempotencyKey: "k-untagged-folded" }),
      ).toBe("m-untagged-folded");

      // Existing untagged key on a running seat gains its folded alias when folded after upgrade.
      expect(done.messageOfKey({ recipient: seatNamed("live-a"), idempotencyKey: "k-untagged-live" })).toBe(
        "m-untagged-live",
      );
      done.renameRecipient(mintEpisodeId(LIVE_EPISODE_ID), seatNamed("live-b"));
      expect(done.messageOfKey({ recipient: seatNamed("live-b"), idempotencyKey: "k-untagged-live" })).toBe(
        "m-untagged-live",
      );
      expect(done.messageOfKey({ recipient: seatNamed("live-a"), idempotencyKey: "k-untagged-live" })).toBe(
        "m-untagged-live",
      );
    });
  });
});
