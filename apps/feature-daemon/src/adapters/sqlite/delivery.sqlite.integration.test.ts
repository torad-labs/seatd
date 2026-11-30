import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { runDeliveryRepositoryContract } from "#features/messaging/delivery.repository.contract.ts";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDeliveryRepositorySqlite } from "./delivery.sqlite.ts";
import { DELIVERY_CHOICE_MIGRATION_SQL } from "./delivery-schema.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

const HELD_AT = 1500;
const LEGACY_ROW_AT = 1000;

// The contract opens a database for each of its tests, and they all stay open until the file's tests are done.
const openDatabases = new DisposableStack();

afterAll(() => {
  openDatabases.dispose();
});

function openMemoryDatabase(): Database {
  return openDatabases.use(openSeatdDatabase({ path: ":memory:" })).database;
}

runDeliveryRepositoryContract("the SQLite delivery repository", () =>
  createDeliveryRepositorySqlite({ database: openMemoryDatabase() }),
);

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`${raw} is not a canonical seat name`);
  }
  return parsed.value;
}

function deliveryWith(
  messageId: string,
  idempotencyKey: string,
  delivery?: "terminal" | "channel",
): StoredDelivery {
  const row: StoredDelivery = {
    messageId,
    sender: "host",
    recipient: seatName("builder-a"),
    text: "host: hello",
    normalizedHash: "host: hello",
    idempotencyKey,
    state: "queued",
    attempts: 0,
    failureReason: undefined,
    baselineBytes: undefined,
    priorMatches: 0,
    enqueuedAt: LEGACY_ROW_AT,
    updatedAt: LEGACY_ROW_AT,
    screenHash: undefined,
    actuatedAt: undefined,
  };
  if (delivery === undefined) {
    return row;
  }
  return { ...row, delivery };
}

describe("the SQLite delivery repository's transactions", () => {
  test("a rolled-back or nested transaction leaves no transaction open on the database", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = createDeliveryRepositorySqlite({ database: seatd.database });

    expect(() =>
      repository.transaction(() => {
        repository.insert(deliveryWith("msg-1", "key-1"));
        throw new Error("the baseline read failed");
      }),
    ).toThrow("the baseline read failed");
    expect(seatd.database.inTransaction).toBe(false);

    repository.transaction(() => {
      repository.transaction(() => repository.insert(deliveryWith("msg-2", "key-2")));
      expect(seatd.database.inTransaction).toBe(true);
    });
    expect(seatd.database.inTransaction).toBe(false);
    expect(repository.get("msg-2")?.messageId).toBe("msg-2");
  });

  test("the hold stamp and the claim are columns of the row", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = createDeliveryRepositorySqlite({ database: seatd.database });
    repository.insert(deliveryWith("msg-1", "key-1"));
    repository.update({
      ...deliveryWith("msg-1", "key-1"),
      state: "confirmed",
      heldAt: HELD_AT,
      claim: { path: "/t/a.jsonl", ordinal: 3 },
    });

    expect(
      seatd.database
        .query(
          "SELECT held_at AS heldAt, claim_path AS claimPath, claim_ordinal AS claimOrdinal FROM message_outbox",
        )
        .get(),
    ).toEqual({ heldAt: HELD_AT, claimPath: "/t/a.jsonl", claimOrdinal: 3 });
  });
});

describe("the SQLite delivery repository's columns", () => {
  test("the hold reason is a column that holds only the reasons a hold gives up with", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = createDeliveryRepositorySqlite({ database: seatd.database });
    repository.insert(deliveryWith("msg-1", "key-1"));
    repository.update({
      ...deliveryWith("msg-1", "key-1"),
      state: "actuating",
      heldAt: HELD_AT,
      holdReason: "modal-probe-failed",
    });

    expect(seatd.database.query("SELECT hold_reason AS holdReason FROM message_outbox").get()).toEqual({
      holdReason: "modal-probe-failed",
    });
    expect(() => seatd.database.run("UPDATE message_outbox SET hold_reason = 'just waiting'")).toThrow();
    expect(repository.get("msg-1")?.holdReason).toBe("modal-probe-failed");
  });

  test("the last check is a column that holds only the reasons §4.4 names", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = createDeliveryRepositorySqlite({ database: seatd.database });
    repository.insert(deliveryWith("msg-1", "key-1"));
    repository.update({
      ...deliveryWith("msg-1", "key-1"),
      state: "actuated",
      lastCheck: "transcript-missing",
    });

    expect(seatd.database.query("SELECT last_check AS lastCheck FROM message_outbox").get()).toEqual({
      lastCheck: "transcript-missing",
    });
    expect(() => seatd.database.run("UPDATE message_outbox SET last_check = 'looked fine'")).toThrow();
    expect(repository.get("msg-1")?.lastCheck).toBe("transcript-missing");
  });
});

/** Two connections need a file. Each test owns its file, as in seatd-database.integration.test.ts. */
const OUTBOX_TEMPORARY_ROOT = "/tmp/sqlite-adapter";

function freshOutboxPath(): string {
  Bun.spawnSync(["mkdir", "-p", OUTBOX_TEMPORARY_ROOT]);
  return `${OUTBOX_TEMPORARY_ROOT}/outbox-${crypto.randomUUID()}.db`;
}

function removeOutbox(path: string): void {
  Bun.spawnSync(["rm", "-f", path, `${path}-wal`, `${path}-shm`]);
}

describe("the SQLite outbox between two connections", () => {
  test("a second connection cannot enqueue between the first one's dedup lookup and its insert", () => {
    const path = freshOutboxPath();
    try {
      using first = openSeatdDatabase({ path });
      using second = openSeatdDatabase({ path });
      second.database.exec("PRAGMA busy_timeout = 50");
      const enqueuer = createDeliveryRepositorySqlite({ database: first.database });
      const rival = createDeliveryRepositorySqlite({ database: second.database });

      enqueuer.transaction(() => {
        expect(enqueuer.findByIdempotency(seatName("builder-a"), "same-key")).toBeUndefined();
        expect(() => rival.transaction(() => rival.insert(deliveryWith("rival", "same-key")))).toThrow(
          "database is locked",
        );
        enqueuer.insert(deliveryWith("first", "same-key"));
      });

      expect(rival.findByIdempotency(seatName("builder-a"), "same-key")?.messageId).toBe("first");
      expect(rival.get("rival")).toBeUndefined();
    } finally {
      removeOutbox(path);
    }
  });

  test("a delivery's hold stamp, hold reason, claim and last check are still there when the database file is opened again", () => {
    const path = freshOutboxPath();
    try {
      {
        using before = openSeatdDatabase({ path });
        const repository = createDeliveryRepositorySqlite({ database: before.database });
        repository.insert(deliveryWith("msg-1", "key-1"));
        repository.update({
          ...deliveryWith("msg-1", "key-1"),
          state: "confirmed",
          heldAt: HELD_AT,
          holdReason: "modal-held",
          claim: { path: "/t/a.jsonl", ordinal: 2 },
          lastCheck: "no-new-match",
        });
      }
      using after = openSeatdDatabase({ path });
      const reopened = createDeliveryRepositorySqlite({ database: after.database });
      expect(reopened.get("msg-1")?.heldAt).toBe(HELD_AT);
      expect(reopened.get("msg-1")?.holdReason).toBe("modal-held");
      expect(reopened.get("msg-1")?.claim).toEqual({ path: "/t/a.jsonl", ordinal: 2 });
      expect(reopened.claimedOrdinals("/t/a.jsonl", "host: hello")).toEqual([2]);
      expect(reopened.get("msg-1")?.lastCheck).toBe("no-new-match");
    } finally {
      removeOutbox(path);
    }
  });
});

describe("the SQLite outbox's delivery choice", () => {
  test("terminal and channel routes survive restart and lookup by idempotency key", () => {
    const path = freshOutboxPath();
    try {
      {
        using before = openSeatdDatabase({ path });
        const repository = createDeliveryRepositorySqlite({ database: before.database });
        repository.insert(deliveryWith("msg-terminal", "terminal-key", "terminal"));
        repository.insert(deliveryWith("msg-channel", "channel-key", "channel"));
      }

      using after = openSeatdDatabase({ path });
      const reopened = createDeliveryRepositorySqlite({ database: after.database });
      expect(reopened.get("msg-terminal")?.delivery).toBe("terminal");
      expect(reopened.findByIdempotency(seatName("builder-a"), "terminal-key")?.delivery).toBe("terminal");
      expect(reopened.get("msg-channel")?.delivery).toBe("channel");
      expect(reopened.findByIdempotency(seatName("builder-a"), "channel-key")?.delivery).toBe("channel");
    } finally {
      removeOutbox(path);
    }
  });
});

describe("the SQLite outbox's previous schema", () => {
  test("the appended migration leaves old rows on the existing default", () => {
    const path = freshOutboxPath();
    try {
      const previous = new Database(path, { create: true });
      previous.run("PRAGMA journal_mode = WAL");
      previous.run("PRAGMA synchronous = NORMAL");
      previous.run("PRAGMA foreign_keys = ON");
      previous.transaction(() => {
        const before = SEATD_MIGRATIONS.indexOf(DELIVERY_CHOICE_MIGRATION_SQL);
        for (const migration of SEATD_MIGRATIONS.slice(0, before)) {
          previous.run(migration);
        }
        previous.run(`PRAGMA user_version = ${before}`);
        previous.run(
          "INSERT INTO message_outbox (message_id, sender, recipient, text, normalized_hash, idempotency_key, state, enqueued_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
          [
            "legacy-msg",
            "host",
            "builder-a",
            "host: existing",
            "host: existing",
            "legacy-key",
            "queued",
            LEGACY_ROW_AT,
            LEGACY_ROW_AT,
          ],
        );
      })();
      previous.close();

      using migrated = openSeatdDatabase({ path });
      const repository = createDeliveryRepositorySqlite({ database: migrated.database });
      expect(repository.findByIdempotency(seatName("builder-a"), "legacy-key")?.delivery).toBe("terminal");
      expect(
        migrated.database
          .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
          .get()?.version,
      ).toBe(SEATD_MIGRATIONS.length);
    } finally {
      removeOutbox(path);
    }
  });
});

describe("the SQLite outbox's order", () => {
  test("deliveries enqueued in the same millisecond come back in the order they were enqueued", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = createDeliveryRepositorySqlite({ database: seatd.database });
    // The ids and the idempotency keys sort the other way from the enqueue order, so neither of
    // them can be what orders the rows.
    const enqueued = ["msg-c", "msg-a", "msg-b"];
    for (const [at, messageId] of enqueued.entries()) {
      repository.insert(deliveryWith(messageId, `key-${enqueued.length - at}`));
    }
    // An update rewrites the row in place, so the first delivery keeps its place in line.
    const first = repository.get("msg-c");
    if (first === undefined) {
      throw new Error("the first delivery was not stored");
    }
    repository.update({ ...first, attempts: 1, updatedAt: 2000 });

    expect(repository.listForRecipient(seatName("builder-a")).map((row) => row.messageId)).toEqual(enqueued);
    expect(repository.listByState("queued").map((row) => row.messageId)).toEqual(enqueued);
  });
});
