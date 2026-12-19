import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDoneRepositorySqlite } from "./done.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { mintEpisodeId } from "./row-values.policy.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

const SCHEMA_28 = 28;
const LIVE_EPISODE_ID = 3;
const PIPE_LIVE_ADOPTION_EPISODE_ID = 7;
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

    seedPipeEpisodes(database);
  } finally {
    database.close();
  }
}

function seedPipeEpisodes(database: Database): void {
  // Episodes 4 -> 5: re-registered pipe seat (origin 4, adoption 5) renamed and already folded to pipe-b BEFORE upgrade.
  database.run(
    "INSERT INTO episodes (id, daemon_run_id, seat, provider, started_at, ended_at, end_reason) VALUES (4, 1, 'pipe-a', '/usr/bin/claude', 4000, 4400, 'daemon_shutdown')",
  );
  database.run(
    "INSERT INTO episodes (id, daemon_run_id, seat, provider, started_at, ended_at, end_reason, pipe_origin) VALUES (5, 1, 'pipe-b', '/usr/bin/claude', 4500, 4900, 'killed', 4)",
  );
  database.run(
    `INSERT INTO message_outbox (message_id, sender, recipient, recipient_episode, episode_key, managed, recipient_session, text, normalized_hash, idempotency_key, state, attempts, prior_matches, enqueued_at, updated_at)
     VALUES ('m-pipe-folded', 'host', 'pipe-a', NULL, NULL, 0, 4, 'host: pipe folded', 'host: pipe folded', 'k-pipe-folded', 'confirmed', 1, 0, 4100, 4150)`,
  );

  // Episodes 6 -> 7: re-registered pipe seat (origin 6, adoption 7) still running at upgrade, folded to pipe-live-b AFTER upgrade.
  database.run(
    "INSERT INTO episodes (id, daemon_run_id, seat, provider, started_at, ended_at, end_reason) VALUES (6, 1, 'pipe-live-a', '/usr/bin/claude', 5000, 5400, 'daemon_shutdown')",
  );
  database.run(
    "INSERT INTO episodes (id, daemon_run_id, seat, provider, started_at, pipe_origin) VALUES (7, 1, 'pipe-live-a', '/usr/bin/claude', 5500, 6)",
  );
  database.run(
    `INSERT INTO message_outbox (message_id, sender, recipient, recipient_episode, episode_key, managed, recipient_session, text, normalized_hash, idempotency_key, state, attempts, prior_matches, enqueued_at, updated_at)
     VALUES ('m-pipe-live', 'host', 'pipe-live-a', NULL, NULL, 0, 6, 'host: pipe live', 'host: pipe live', 'k-pipe-live', 'confirmed', 1, 0, 5100, 5150)`,
  );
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

describe("schema 28 to 30 upgrade (re-registered pipe seats)", () => {
  test("resolves re-registered pipe seats via pipe_origin for both previously-folded and post-upgrade-folded runs", () => {
    withDatabaseFile((path) => {
      seedSchema28Database(path);
      using upgraded = openSeatdDatabase({ path });
      const done = createDoneRepositorySqlite(upgraded.database);

      // Previously-folded re-registered pipe seat (origin 4 -> adoption 5 folded to pipe-b).
      expect(done.messageOfKey({ recipient: seatNamed("pipe-a"), idempotencyKey: "k-pipe-folded" })).toBe(
        "m-pipe-folded",
      );
      expect(done.messageOfKey({ recipient: seatNamed("pipe-b"), idempotencyKey: "k-pipe-folded" })).toBe(
        "m-pipe-folded",
      );

      // Post-upgrade-folded re-registered pipe seat (origin 6 -> adoption 7 folded to pipe-live-b after upgrade).
      expect(done.messageOfKey({ recipient: seatNamed("pipe-live-a"), idempotencyKey: "k-pipe-live" })).toBe(
        "m-pipe-live",
      );
      done.renameRecipient(mintEpisodeId(PIPE_LIVE_ADOPTION_EPISODE_ID), seatNamed("pipe-live-b"));
      expect(done.messageOfKey({ recipient: seatNamed("pipe-live-b"), idempotencyKey: "k-pipe-live" })).toBe(
        "m-pipe-live",
      );
      expect(done.messageOfKey({ recipient: seatNamed("pipe-live-a"), idempotencyKey: "k-pipe-live" })).toBe(
        "m-pipe-live",
      );
    });
  });
});
