import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { runDeliveryRepositoryContract } from "#features/messaging/delivery.repository.contract.ts";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { memoryDatabases } from "./_memory-database.ts";
import { migrate } from "./_older-schema.ts";
import { ownDatabasePath, removeOwnDatabase } from "./_own-database-file.ts";
import { createDeliveryRepositorySqlite } from "./delivery.sqlite.ts";
import { DELIVERY_CHOICE_MIGRATION_SQL } from "./delivery-schema.sqlite.ts";
import { SEATD_MIGRATIONS } from "./migrations.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

const HELD_AT = 1500;
const LEGACY_ROW_AT = 1000;
const CHECK_FAILED = /CHECK constraint failed/u;

const memoryDatabase = memoryDatabases();

runDeliveryRepositoryContract("the SQLite delivery repository", () =>
  createDeliveryRepositorySqlite({ database: memoryDatabase() }),
);

function deliveryWith(
  messageId: string,
  idempotencyKey: string,
  delivery?: "terminal" | "channel",
): StoredDelivery {
  const row: StoredDelivery = {
    messageId,
    sender: "host",
    recipient: seatNamed("builder-a"),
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
});

describe("the SQLite delivery repository's constrained reasons", () => {
  test("a held or failed delivery keeps its timestamp and its constrained reasons intact after invalid writes", () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const repository = createDeliveryRepositorySqlite({ database: seatd.database });
    const queued = deliveryWith("msg-1", "key-1");
    repository.insert(queued);
    const held = {
      ...queued,
      state: "actuating",
      heldAt: HELD_AT,
      holdReason: "modal-probe-failed",
    } as const;
    repository.update(held);
    expect(() => seatd.database.run("UPDATE message_outbox SET hold_reason = 'just waiting'")).toThrow();
    expect(repository.get("msg-1")?.holdReason).toBe("modal-probe-failed");

    repository.update({ ...held, state: "actuated", lastCheck: "transcript-missing" });
    expect(() => seatd.database.run("UPDATE message_outbox SET last_check = 'looked fine'")).toThrow();
    expect(repository.get("msg-1")?.lastCheck).toBe("transcript-missing");
    expect(
      seatd.database
        .query(
          "SELECT held_at AS heldAt, hold_reason AS holdReason, last_check AS lastCheck FROM message_outbox",
        )
        .get(),
    ).toEqual({ heldAt: HELD_AT, holdReason: "modal-probe-failed", lastCheck: "transcript-missing" });

    expect(repository.get("msg-1")?.failureKind).toBeUndefined();
    const failed = {
      state: "failed",
      failureReason: "pipe seat: the seat's launcher has never asked for input, so it carries none",
      failureKind: "launcher-not-asking",
    } as const;
    repository.insert({ ...deliveryWith("msg-2", "key-2"), ...failed });
    expect(repository.get("msg-2")?.failureKind).toBe("launcher-not-asking");
    repository.update({ ...held, ...failed });
    expect(repository.get("msg-1")?.failureKind).toBe("launcher-not-asking");
    expect(() => seatd.database.run("UPDATE message_outbox SET failure_kind = 'not-a-kind'")).toThrow(
      CHECK_FAILED,
    );
  });
});

describe("the SQLite outbox between two connections", () => {
  test("a second connection cannot enqueue between the first one's dedup lookup and its insert", () => {
    const path = ownDatabasePath("sqlite-outbox");
    try {
      using first = openSeatdDatabase({ path });
      using second = openSeatdDatabase({ path });
      second.database.exec("PRAGMA busy_timeout = 50");
      const enqueuer = createDeliveryRepositorySqlite({ database: first.database });
      const rival = createDeliveryRepositorySqlite({ database: second.database });

      enqueuer.transaction(() => {
        expect(enqueuer.findByIdempotency(seatNamed("builder-a"), "same-key")).toBeUndefined();
        expect(() => rival.transaction(() => rival.insert(deliveryWith("rival", "same-key")))).toThrow(
          "database is locked",
        );
        enqueuer.insert(deliveryWith("first", "same-key"));
      });

      expect(rival.findByIdempotency(seatNamed("builder-a"), "same-key")?.messageId).toBe("first");
      expect(rival.get("rival")).toBeUndefined();
    } finally {
      removeOwnDatabase(path);
    }
  });
});

describe("the SQLite outbox across a restart", () => {
  test("routes and confirmation evidence survive reopen and agree across both lookup keys", () => {
    const path = ownDatabasePath("sqlite-outbox");
    try {
      {
        using before = openSeatdDatabase({ path });
        const repository = createDeliveryRepositorySqlite({ database: before.database });
        const terminal = deliveryWith("msg-1", "key-1", "terminal");
        repository.insert(terminal);
        repository.insert(deliveryWith("msg-channel", "channel-key", "channel"));
        repository.update({
          ...terminal,
          state: "confirmed",
          heldAt: HELD_AT,
          holdReason: "modal-held",
          claim: { path: "/t/a.jsonl", ordinal: 2 },
          lastCheck: "no-new-match",
        });
      }
      using after = openSeatdDatabase({ path });
      const reopened = createDeliveryRepositorySqlite({ database: after.database });
      const stored = reopened.get("msg-1");
      expect(stored).toMatchObject({
        delivery: "terminal",
        heldAt: HELD_AT,
        holdReason: "modal-held",
        claim: { path: "/t/a.jsonl", ordinal: 2 },
        lastCheck: "no-new-match",
      });
      expect(reopened.findByIdempotency(seatNamed("builder-a"), "key-1")).toEqual(stored);
      expect(reopened.claimedOrdinals("/t/a.jsonl", "host: hello")).toEqual([2]);
      expect(
        after.database
          .query(
            "SELECT claim_path AS path, claim_ordinal AS ordinal FROM message_outbox WHERE message_id = 'msg-1'",
          )
          .get(),
      ).toEqual({ path: "/t/a.jsonl", ordinal: 2 });
      expect(reopened.get("msg-channel")?.delivery).toBe("channel");
      expect(reopened.findByIdempotency(seatNamed("builder-a"), "channel-key")?.delivery).toBe("channel");
    } finally {
      removeOwnDatabase(path);
    }
  });
});

describe("the SQLite outbox's previous schema", () => {
  test("the appended migration leaves old rows on the existing default", () => {
    const path = ownDatabasePath("sqlite-outbox");
    try {
      const previous = new Database(path, { create: true });
      previous.run("PRAGMA journal_mode = WAL");
      previous.run("PRAGMA synchronous = NORMAL");
      previous.run("PRAGMA foreign_keys = ON");
      previous.transaction(() => {
        const before = SEATD_MIGRATIONS.indexOf(DELIVERY_CHOICE_MIGRATION_SQL);
        migrate(previous, { to: before });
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
      expect(repository.findByIdempotency(seatNamed("builder-a"), "legacy-key")?.delivery).toBe("terminal");
      expect(
        migrated.database
          .query<{ version: number }, []>("SELECT user_version AS version FROM pragma_user_version")
          .get()?.version,
      ).toBe(SEATD_MIGRATIONS.length);
    } finally {
      removeOwnDatabase(path);
    }
  });
});
