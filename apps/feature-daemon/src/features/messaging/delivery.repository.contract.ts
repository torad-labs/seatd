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
  test("deduplication is per recipient but message ids are global, even after a rejected insert", () => {
    const repository = create();
    const key = "shared";
    const first = deliveryFor("msg-1", "builder-a", { idempotencyKey: key });
    const second = deliveryFor("msg-2", "builder-b", { idempotencyKey: key });
    expect(repository.get("msg-1")).toBeUndefined();
    expect(repository.findByIdempotency(first.recipient, key)).toBeUndefined();
    repository.insert(first);
    expect(() => repository.insert({ ...first, messageId: "msg-2" })).toThrow();
    expect(repository.get("msg-2")).toBeUndefined();
    expect(() => repository.insert({ ...second, messageId: "msg-1" })).toThrow();
    expect(repository.findByIdempotency(second.recipient, key)).toBeUndefined();
    repository.insert(second);
    expect(repository.get("msg-1")).toEqual(first);
    expect(repository.get("msg-2")).toEqual(second);
    expect(repository.findByIdempotency(first.recipient, key)).toEqual(first);
    expect(repository.findByIdempotency(second.recipient, key)).toEqual(second);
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
}

function defineUpdateAndListTests(create: CreateRepository): void {
  test("keyless duplicates keep their enqueue order in both indexes across an update", () => {
    const repository = create();
    const row = deliveryFor("msg-1", "builder-a", { enqueuedAt: 3000 });
    const tied = deliveryFor("msg-4", "builder-a", { enqueuedAt: 3000 });
    const older = deliveryFor("msg-2", "builder-a", {
      idempotencyKey: "k2",
      state: "actuated",
      enqueuedAt: 1000,
    });
    const other = deliveryFor("msg-3", "builder-b", { idempotencyKey: "k3", enqueuedAt: 2000 });
    expect(() => repository.update(row)).toThrow();
    repository.insert(row);
    repository.insert(older);
    repository.insert(other);
    repository.insert(tied);
    expect(repository.get(row.messageId)).toEqual(row);
    expect(repository.get(tied.messageId)).toEqual(tied);
    expect(repository.listByState("queued")).toEqual([other, row, tied]);
    expect(repository.listForRecipient(row.recipient)).toEqual([older, row, tied]);
    const updated: StoredDelivery = {
      ...row,
      state: "actuated",
      attempts: 2,
      screenHash: 0x9f_2c,
      actuatedAt: 4000,
      updatedAt: 4000,
    };
    repository.update(updated);
    expect(repository.get("msg-1")).toEqual(updated);
    expect(repository.listByState("queued")).toEqual([other, tied]);
    expect(repository.listByState("actuated")).toEqual([older, updated]);
    expect(repository.listForRecipient(row.recipient)).toEqual([older, updated, tied]);
  });
}

function defineHoldTests(create: CreateRepository): void {
  test("a held delivery clears its hold on actuation and its last check on confirmation", () => {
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
    expect(repository.listByState("actuating")).toEqual([held]);

    repository.update({ ...held, holdReason: "modal-held", updatedAt: 1550 });
    expect(repository.get("msg-1")?.holdReason).toBe("modal-held");

    const released: StoredDelivery = {
      ...held,
      state: "actuated",
      heldAt: undefined,
      holdReason: undefined,
      updatedAt: 1600,
    };
    repository.update(released);
    expect(repository.get("msg-1")).toEqual(released);
    expect(repository.get("msg-1")?.lastCheck).toBeUndefined();

    const unreadable: StoredDelivery = { ...released, lastCheck: "transcript-unreadable", updatedAt: 1650 };
    repository.update(unreadable);
    expect(repository.get("msg-1")).toEqual(unreadable);
    expect(repository.listByState("actuated")).toEqual([unreadable]);

    const unmatched: StoredDelivery = { ...unreadable, lastCheck: "no-new-match", updatedAt: 1680 };
    repository.update(unmatched);
    expect(repository.findByIdempotency(row.recipient, "key-1")).toEqual(unmatched);

    const claimed: StoredDelivery = {
      ...unmatched,
      state: "confirmed",
      claim: { path: "/t/a.jsonl", ordinal: 2 },
      lastCheck: undefined,
      updatedAt: 1700,
    };
    repository.update(claimed);
    expect(repository.get("msg-1")).toEqual(claimed);
    expect(repository.claimedOrdinals("/t/a.jsonl", row.normalizedHash)).toEqual([2]);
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
    defineClaimTests(create);
    defineNativeTargetTests(create);
    defineManagedTests(create);
    defineChannelPacingTests(create);
    defineTransactionTests(create);
    defineNestedTransactionTests(create);
  });
}
