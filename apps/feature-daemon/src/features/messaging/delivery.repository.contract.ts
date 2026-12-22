import { describe, expect, test } from "bun:test";
import { parseSeatId } from "#kernel/seat-id.ts";
import { type CreateRepository, confirmedOn, deliveryFor, seatName } from "./_delivery-contract-fixtures.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import { defineChannelPacingTests, defineManagedTests } from "./delivery-episode.repository.contract.ts";
import {
  defineNestedTransactionTests,
  defineTransactionTests,
} from "./delivery-transaction.repository.contract.ts";

/** The claims the claimedOrdinals test makes: two on one file and text, one on another file, one on another text. */
const ORDINAL_FIRST_ON_FILE = 1;
const ORDINAL_SECOND_ON_FILE = 3;
const ORDINAL_ON_OTHER_FILE = 7;
const ORDINAL_ON_OTHER_TEXT = 9;
/** When the hold test stamps the delivery held. */
const HELD_AT = 1500;

function defineWatchTests(create: CreateRepository): void {
  test("a keyed delivery wake sees the committed state, never a rolled-back savepoint", async () => {
    const repository = create();
    const row = deliveryFor("watched", "builder-a");
    const stopped = new AbortController();
    const changed = repository.nextChange(row.messageId, stopped.signal);
    expect(() =>
      repository.transaction(() => {
        repository.transaction(() => repository.insert(row));
        throw new Error("rollback");
      }),
    ).toThrow("rollback");
    repository.insert({ ...row, messageId: "other" });
    repository.insert({ ...row, state: "failed" });
    expect(await changed).toEqual({ messageId: "watched", state: "failed" });
    const last = repository.nextChange(row.messageId, stopped.signal);
    stopped.abort();
    expect(await last).toBeUndefined();
  });
}

function defineInsertTests(create: CreateRepository): void {
  test("an inserted delivery is found by id and by idempotency key", () => {
    const repository = create();
    const row = deliveryFor("msg-1", "builder-a", { idempotencyKey: "key-1" });
    repository.insert(row);
    expect(repository.get("msg-1")).toEqual(row);
    expect(repository.findByIdempotency(seatName("builder-a"), "key-1")).toEqual(row);
  });

  test("a delivery without an idempotency key needs no dedup", () => {
    const repository = create();
    const first = deliveryFor("msg-1", "builder-a");
    const second = deliveryFor("msg-2", "builder-a");
    repository.insert(first);
    repository.insert(second);
    expect(repository.get("msg-1")).toEqual(first);
    expect(repository.get("msg-2")).toEqual(second);
  });

  test("two deliveries with the same recipient and idempotency key: the second insert throws and the first stays", () => {
    const repository = create();
    repository.insert(deliveryFor("msg-1", "builder-a", { idempotencyKey: "dup-key" }));
    expect(() =>
      repository.insert(deliveryFor("msg-2", "builder-a", { idempotencyKey: "dup-key" })),
    ).toThrow();
    expect(repository.get("msg-1")?.messageId).toBe("msg-1");
    expect(repository.get("msg-2")).toBeUndefined();
  });

  test("the same idempotency key on different recipients is allowed", () => {
    const repository = create();
    repository.insert(deliveryFor("msg-1", "builder-a", { idempotencyKey: "shared" }));
    repository.insert(deliveryFor("msg-2", "builder-b", { idempotencyKey: "shared" }));
    expect(repository.findByIdempotency(seatName("builder-a"), "shared")?.messageId).toBe("msg-1");
    expect(repository.findByIdempotency(seatName("builder-b"), "shared")?.messageId).toBe("msg-2");
  });

  test("duplicate message id throws", () => {
    const repository = create();
    repository.insert(deliveryFor("msg-1", "builder-a", { idempotencyKey: "k1" }));
    expect(() => repository.insert(deliveryFor("msg-1", "builder-b", { idempotencyKey: "k2" }))).toThrow();
  });
}

function defineKeyTests(create: CreateRepository): void {
  test("a key written through the outbox, by name or pinned, is never an old key a pinned send may retry", () => {
    const repository = create();
    const recipientEpisode = parseSeatId("seat_17");
    if (recipientEpisode === undefined) {
      throw new Error("expected a valid episode id");
    }
    repository.insert(deliveryFor("named", "builder-a", { idempotencyKey: "k-named" }));
    repository.insert({
      ...deliveryFor("pinned", "builder-a", { idempotencyKey: "k-pinned" }),
      recipientEpisode,
    });
    const recipient = seatName("builder-a");
    const answers = ["k-named", "k-pinned"].map((idempotencyKey) =>
      repository.legacyMessageId(recipient, idempotencyKey),
    );
    expect(answers).toEqual([undefined, undefined]);
  });

  test("a missing message and idempotency lookup is undefined", () => {
    const repository = create();
    expect(repository.get("nope")).toBeUndefined();
    expect(repository.findByIdempotency(seatName("builder-a"), "nope")).toBeUndefined();
  });
}

function defineUpdateAndListTests(create: CreateRepository): void {
  test("an updated delivery replaces the stored row", () => {
    const repository = create();
    const row = deliveryFor("msg-1", "builder-a", { idempotencyKey: "key-1" });
    repository.insert(row);
    const updated: StoredDelivery = {
      ...row,
      state: "actuated",
      attempts: 2,
      screenHash: 0x9f_2c,
      actuatedAt: 2000,
      updatedAt: 2000,
    };
    repository.update(updated);
    expect(repository.get("msg-1")).toEqual(updated);
  });

  test("updating a missing delivery throws", () => {
    const repository = create();
    expect(() => repository.update(deliveryFor("ghost", "builder-a"))).toThrow();
  });

  test("listByState returns only rows in that state, ordered by enqueuedAt", () => {
    const repository = create();
    repository.insert(
      deliveryFor("msg-1", "builder-a", { idempotencyKey: "k1", state: "queued", enqueuedAt: 3000 }),
    );
    repository.insert(
      deliveryFor("msg-2", "builder-a", { idempotencyKey: "k2", state: "actuated", enqueuedAt: 1000 }),
    );
    repository.insert(
      deliveryFor("msg-3", "builder-b", { idempotencyKey: "k3", state: "queued", enqueuedAt: 2000 }),
    );
    expect(repository.listByState("queued").map((row) => row.messageId)).toEqual(["msg-3", "msg-1"]);
  });

  test("listForRecipient returns only that recipient, ordered by enqueuedAt", () => {
    const repository = create();
    repository.insert(
      deliveryFor("msg-1", "builder-a", { idempotencyKey: "k1", state: "queued", enqueuedAt: 3000 }),
    );
    repository.insert(
      deliveryFor("msg-2", "builder-b", { idempotencyKey: "k2", state: "queued", enqueuedAt: 1000 }),
    );
    repository.insert(
      deliveryFor("msg-3", "builder-a", { idempotencyKey: "k3", state: "queued", enqueuedAt: 2000 }),
    );
    expect(repository.listForRecipient(seatName("builder-a")).map((row) => row.messageId)).toEqual([
      "msg-3",
      "msg-1",
    ]);
  });
}

function defineHoldTests(create: CreateRepository): void {
  test("the hold stamp, its reason and the transcript claim survive a round trip and can be cleared again", () => {
    const repository = create();
    const row = deliveryFor("msg-1", "builder-a", { idempotencyKey: "key-1", state: "actuating" });
    repository.insert(row);

    const held: StoredDelivery = {
      ...row,
      heldAt: HELD_AT,
      holdReason: "modal-probe-failed",
      updatedAt: 1500,
    };
    repository.update(held);
    expect(repository.get("msg-1")).toEqual(held);
    expect(repository.listByState("actuating")[0]?.heldAt).toBe(HELD_AT);
    expect(repository.listByState("actuating")[0]?.holdReason).toBe("modal-probe-failed");

    repository.update({ ...held, holdReason: "modal-held", updatedAt: 1550 });
    expect(repository.get("msg-1")?.holdReason).toBe("modal-held");

    const released: StoredDelivery = {
      ...held,
      heldAt: undefined,
      holdReason: undefined,
      updatedAt: 1600,
    };
    repository.update(released);
    expect(repository.get("msg-1")?.heldAt).toBeUndefined();
    expect(repository.get("msg-1")?.holdReason).toBeUndefined();

    const claimed: StoredDelivery = {
      ...released,
      state: "confirmed",
      claim: { path: "/t/a.jsonl", ordinal: 2 },
      updatedAt: 1700,
    };
    repository.update(claimed);
    expect(repository.get("msg-1")).toEqual(claimed);
  });
}

function defineLastCheckTests(create: CreateRepository): void {
  test("the last confirmation check survives a round trip, changes, and is cleared again", () => {
    const repository = create();
    const row = deliveryFor("msg-1", "builder-a", { idempotencyKey: "key-1", state: "actuated" });
    repository.insert(row);
    expect(repository.get("msg-1")?.lastCheck).toBeUndefined();

    const unreadable: StoredDelivery = { ...row, lastCheck: "transcript-unreadable", updatedAt: 1500 };
    repository.update(unreadable);
    expect(repository.get("msg-1")).toEqual(unreadable);
    expect(repository.listByState("actuated")[0]?.lastCheck).toBe("transcript-unreadable");

    const unmatched: StoredDelivery = { ...unreadable, lastCheck: "no-new-match", updatedAt: 1600 };
    repository.update(unmatched);
    expect(repository.findByIdempotency(seatName("builder-a"), "key-1")?.lastCheck).toBe("no-new-match");

    repository.update({ ...unmatched, state: "confirmed", lastCheck: undefined, updatedAt: 1700 });
    expect(repository.get("msg-1")?.lastCheck).toBeUndefined();
    expect(repository.get("msg-1")?.state).toBe("confirmed");
  });
}

function defineClaimTests(create: CreateRepository): void {
  test("claimedOrdinals lists the claims on one file and one text, and no other", () => {
    const repository = create();
    repository.insert(
      confirmedOn({ id: "msg-1", path: "/t/a.jsonl", text: "host: ping", ordinal: ORDINAL_FIRST_ON_FILE }),
    );
    repository.insert(
      confirmedOn({ id: "msg-2", path: "/t/a.jsonl", text: "host: ping", ordinal: ORDINAL_SECOND_ON_FILE }),
    );
    repository.insert(
      confirmedOn({ id: "msg-3", path: "/t/b.jsonl", text: "host: ping", ordinal: ORDINAL_ON_OTHER_FILE }),
    );
    repository.insert(
      confirmedOn({ id: "msg-4", path: "/t/a.jsonl", text: "host: pong", ordinal: ORDINAL_ON_OTHER_TEXT }),
    );
    repository.insert(deliveryFor("msg-5", "builder-a", { state: "actuated" }));

    expect([...repository.claimedOrdinals("/t/a.jsonl", "host: ping")].sort()).toEqual([
      ORDINAL_FIRST_ON_FILE,
      ORDINAL_SECOND_ON_FILE,
    ]);
    expect(repository.claimedOrdinals("/t/b.jsonl", "host: ping")).toEqual([ORDINAL_ON_OTHER_FILE]);
    expect(repository.claimedOrdinals("/t/c.jsonl", "host: ping")).toEqual([]);
  });
}

function defineNativeTargetTests(create: CreateRepository): void {
  test("a native delivery retains its selected session through a state change", () => {
    const repository = create();
    const row: StoredDelivery = {
      ...deliveryFor("msg-native", "builder-a", { state: "actuating" }),
      delivery: "channel",
      nativeSessionId: "selected-peer-session",
    };
    repository.insert(row);
    repository.update({ ...row, state: "actuated", updatedAt: 2000 });

    expect(repository.get(row.messageId)?.nativeSessionId).toBe("selected-peer-session");
  });

  test("a delivery keeps the session it was sent to through a state change", () => {
    const repository = create();
    const row: StoredDelivery = {
      ...deliveryFor("msg-session", "builder-a"),
      recipientSession: parseSeatId("seat_7"),
    };
    repository.insert(row);
    repository.update({ ...row, state: "actuating", updatedAt: 2000 });

    expect(repository.get(row.messageId)?.recipientSession).toBe(parseSeatId("seat_7"));
  });
}

/** The behavior every DeliveryRepository adapter must show, SQLite included. */
export function runDeliveryRepositoryContract(name: string, create: CreateRepository): void {
  describe(`${name} keeps the delivery repository contract`, () => {
    defineWatchTests(create);
    defineInsertTests(create);
    defineKeyTests(create);
    defineUpdateAndListTests(create);
    defineHoldTests(create);
    defineLastCheckTests(create);
    defineClaimTests(create);
    defineNativeTargetTests(create);
    defineManagedTests(create);
    defineChannelPacingTests(create);
    defineTransactionTests(create);
    defineNestedTransactionTests(create);
  });
}
