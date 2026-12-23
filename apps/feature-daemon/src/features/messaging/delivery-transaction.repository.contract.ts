import { expect, test } from "bun:test";
import { type CreateRepository, deliveryFor, seatName } from "./_delivery-contract-fixtures.ts";

export function defineTransactionTests(create: CreateRepository): void {
  test("a failed transaction releases its key for a new, readable and durable write", () => {
    const repository = create();
    const kept = deliveryFor("msg-0", "builder-a", { idempotencyKey: "key-0" });
    repository.insert(kept);

    expect(() =>
      repository.transaction(() => {
        repository.insert(deliveryFor("msg-1", "builder-a", { idempotencyKey: "key-1" }));
        repository.update({ ...kept, state: "actuating", updatedAt: 2000 });
        throw new Error("the baseline read failed");
      }),
    ).toThrow("the baseline read failed");

    expect(repository.get("msg-1")).toBeUndefined();
    expect(repository.findByIdempotency(seatName("builder-a"), "key-1")).toBeUndefined();
    expect(repository.get("msg-0")).toEqual(kept);
    // The key the undone insert held is free again.
    const retry = deliveryFor("msg-2", "builder-a", { idempotencyKey: "key-1" });
    const seenInside = repository.transaction(() => {
      repository.insert(retry);
      return repository.findByIdempotency(retry.recipient, "key-1");
    });
    expect(seenInside).toEqual(retry);
    expect(repository.get("msg-2")).toEqual(retry);
  });
}

export function defineNestedTransactionTests(create: CreateRepository): void {
  test("an inner transaction that throws undoes only its own writes", () => {
    const repository = create();
    repository.transaction(() => {
      repository.insert(deliveryFor("msg-1", "builder-a", { idempotencyKey: "key-1" }));
      expect(() =>
        repository.transaction(() => {
          repository.insert(deliveryFor("msg-2", "builder-a", { idempotencyKey: "key-2" }));
          throw new Error("inner");
        }),
      ).toThrow("inner");
      repository.insert(deliveryFor("msg-3", "builder-a", { idempotencyKey: "key-3" }));
    });
    expect(repository.get("msg-1")?.messageId).toBe("msg-1");
    expect(repository.get("msg-2")).toBeUndefined();
    expect(repository.get("msg-3")?.messageId).toBe("msg-3");
  });

  test("a duplicate key caught inside a transaction leaves the transaction's other writes in place", () => {
    const repository = create();
    repository.insert(deliveryFor("msg-1", "builder-a", { idempotencyKey: "dup" }));
    repository.transaction(() => {
      expect(() => repository.insert(deliveryFor("msg-2", "builder-a", { idempotencyKey: "dup" }))).toThrow();
      repository.insert(deliveryFor("msg-3", "builder-a", { idempotencyKey: "other" }));
    });
    expect(repository.get("msg-2")).toBeUndefined();
    expect(repository.get("msg-3")?.messageId).toBe("msg-3");
  });
}
