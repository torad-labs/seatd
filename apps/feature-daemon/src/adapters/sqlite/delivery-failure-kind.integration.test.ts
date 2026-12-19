import { expect, test } from "bun:test";
import type { StoredDelivery } from "#features/messaging/delivery.types.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createDeliveryRepositorySqlite } from "./delivery.sqlite.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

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

test("failure_kind round-trips on a failed delivery and stays absent otherwise", () => {
  using seatd = openSeatdDatabase({ path: ":memory:" });
  const repository = createDeliveryRepositorySqlite({ database: seatd.database });
  repository.insert(deliveryWith("msg-ok", "key-ok"));
  repository.insert({
    ...deliveryWith("msg-unasked", "key-unasked"),
    state: "failed",
    failureReason: "pipe seat: the seat's launcher has never asked for input, so it carries none",
    failureKind: "launcher-not-asking",
  });
  expect(repository.get("msg-ok")?.failureKind).toBeUndefined();
  expect(repository.get("msg-unasked")?.failureKind).toBe("launcher-not-asking");
});
