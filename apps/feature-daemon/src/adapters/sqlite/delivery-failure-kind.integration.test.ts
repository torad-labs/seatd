import { expect, test } from "bun:test";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDeliveryRepositorySqlite } from "./delivery.sqlite.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

const CHECK_FAILED = /CHECK constraint failed/u;

function seatName(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`invalid seat name: ${raw}`);
  }
  return parsed.value;
}

function deliveryWith(messageId: string, key: string): StoredDelivery {
  return {
    messageId,
    sender: "host",
    recipient: seatName("builder-a"),
    text: "host: hello",
    normalizedHash: "hash-hello",
    idempotencyKey: key,
    state: "queued",
    attempts: 0,
    failureReason: undefined,
    baselineBytes: undefined,
    priorMatches: 0,
    enqueuedAt: 1000,
    updatedAt: 1000,
    screenHash: undefined,
    actuatedAt: undefined,
  };
}

test("failure_kind round-trips on insert and update, stays absent otherwise, and rejects unknown values", () => {
  using seatd = openSeatdDatabase({ path: ":memory:" });
  const repository = createDeliveryRepositorySqlite({ database: seatd.database });
  const ok = deliveryWith("msg-ok", "key-ok");
  repository.insert(ok);
  repository.insert({
    ...deliveryWith("msg-unasked", "key-unasked"),
    state: "failed",
    failureReason: "pipe seat: the seat's launcher has never asked for input, so it carries none",
    failureKind: "launcher-not-asking",
  });
  expect(repository.get("msg-ok")?.failureKind).toBeUndefined();
  expect(repository.get("msg-unasked")?.failureKind).toBe("launcher-not-asking");

  const updated = deliveryWith("msg-updated", "key-updated");
  repository.insert(updated);
  repository.update({
    ...updated,
    state: "failed",
    failureReason: "pipe seat: the seat's launcher did not ask for input within 5000 ms, so it carries none",
    failureKind: "launcher-not-asking",
  });
  expect(repository.get("msg-updated")?.failureKind).toBe("launcher-not-asking");

  expect(() => {
    seatd.database
      .query("UPDATE message_outbox SET failure_kind = 'not-a-kind' WHERE message_id = 'msg-ok'")
      .run();
  }).toThrow(CHECK_FAILED);
});
