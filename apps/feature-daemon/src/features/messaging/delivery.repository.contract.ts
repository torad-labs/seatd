import { describe, expect, test } from "bun:test";
import { parseSeatId } from "#kernel/seat-id.ts";
import { type CreateRepository, confirmedOn, deliveryFor } from "./_delivery-contract-fixtures.ts";
import type { StoredDelivery } from "./delivery.types.ts";
import { defineChannelPacingTests, defineManagedTests } from "./delivery-episode.repository.contract.ts";
import { definePruneTests } from "./delivery-prune.repository.contract.ts";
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
    // A key written through the outbox is never an old key, which a pinned send may retry.
    expect(repository.legacyMessageId(first.recipient, key)).toBeUndefined();
  });
}

/** A queued row as each later step writes it, from its hold to its claim. */
function laterStepsOf(row: StoredDelivery): readonly StoredDelivery[] {
  const held: StoredDelivery = {
    ...row,
    state: "actuating",
    heldAt: HELD_AT,
    holdReason: "modal-probe-failed",
    updatedAt: HELD_AT,
  };
  const actuated: StoredDelivery = {
    ...row,
    state: "actuated",
    attempts: 2,
    screenHash: 0x9f_2c,
    actuatedAt: 2000,
    updatedAt: 2000,
  };
  return [
    held,
    { ...held, holdReason: "modal-held", updatedAt: 1550 },
    { ...row, state: "actuating", updatedAt: 1600 },
    actuated,
    { ...actuated, lastCheck: "transcript-unreadable", updatedAt: 2100 },
    { ...actuated, lastCheck: "no-new-match", updatedAt: 2200 },
    { ...actuated, state: "confirmed", claim: { path: "/t/a.jsonl", ordinal: 2 }, updatedAt: 2300 },
  ];
}

function defineUpdateAndListTests(create: CreateRepository): void {
  test("the message, key and state views keep the whole row, its native peer too, from admission to its claim", () => {
    const repository = create();
    const row: StoredDelivery = {
      ...deliveryFor("msg-1", "builder-a", { idempotencyKey: "key-1" }),
      delivery: "channel",
      nativeSessionId: "selected-peer-session",
      recipientSession: parseSeatId("seat_7"),
    };
    expect(() => repository.update(row)).toThrow();
    expect(repository.get(row.messageId)).toBeUndefined();
    expect(repository.findByIdempotency(row.recipient, "key-1")).toBeUndefined();

    for (const current of [row, ...laterStepsOf(row)]) {
      if (current === row) {
        repository.insert(current);
      } else {
        repository.update(current);
      }
      const label = `${current.state} at ${current.updatedAt}`;
      expect(repository.get(row.messageId), label).toEqual(current);
      expect(repository.findByIdempotency(row.recipient, "key-1"), label).toEqual(current);
      expect(repository.listByState(current.state), label).toEqual([current]);
    }
    expect(repository.claimedOrdinals("/t/a.jsonl", row.normalizedHash)).toEqual([2]);
  });
}

function defineOrderTests(create: CreateRepository): void {
  test("both indexes list whole rows in enqueue order, and an update moves only its own row between states", () => {
    const repository = create();
    // The ids and the keys sort the other way from the enqueue order, and two rows have no key at all.
    const first = deliveryFor("msg-d", "builder-a", { enqueuedAt: 3000 });
    const tied = [
      deliveryFor("msg-c", "builder-a", { idempotencyKey: "key-2", enqueuedAt: 3000 }),
      deliveryFor("msg-b", "builder-a", { idempotencyKey: "key-1", enqueuedAt: 3000 }),
      deliveryFor("msg-a", "builder-a", { enqueuedAt: 3000 }),
    ];
    const older = deliveryFor("older", "builder-a", { state: "actuated", enqueuedAt: 1000 });
    const other = deliveryFor("other", "builder-b", { idempotencyKey: "key-3", enqueuedAt: 2000 });
    for (const row of [first, ...tied, older, other]) {
      repository.insert(row);
    }
    expect(repository.listByState("queued")).toEqual([other, first, ...tied]);
    expect(repository.listForRecipient(first.recipient)).toEqual([older, first, ...tied]);

    // An update rewrites the row in place, so the first delivery keeps its place in line.
    const retried: StoredDelivery = { ...first, attempts: 1, updatedAt: 3500 };
    repository.update(retried);
    expect(repository.listByState("queued")).toEqual([other, retried, ...tied]);
    expect(repository.listForRecipient(first.recipient)).toEqual([older, retried, ...tied]);

    const updated: StoredDelivery = {
      ...retried,
      state: "actuated",
      attempts: 2,
      screenHash: 0x9f_2c,
      actuatedAt: 4000,
      updatedAt: 4000,
    };
    repository.update(updated);
    expect(repository.get(first.messageId)).toEqual(updated);
    expect(repository.listByState("queued")).toEqual([other, ...tied]);
    expect(repository.listByState("actuated")).toEqual([older, updated]);
    expect(repository.listForRecipient(first.recipient)).toEqual([older, updated, ...tied]);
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

/** The behavior every DeliveryRepository adapter must show, SQLite included. */
export function runDeliveryRepositoryContract(name: string, create: CreateRepository): void {
  describe(`${name} keeps the delivery repository contract`, () => {
    defineWatchTests(create);
    defineInsertTests(create);
    defineUpdateAndListTests(create);
    defineOrderTests(create);
    defineClaimTests(create);
    definePruneTests(create);
    defineManagedTests(create);
    defineChannelPacingTests(create);
    defineTransactionTests(create);
    defineNestedTransactionTests(create);
  });
}
