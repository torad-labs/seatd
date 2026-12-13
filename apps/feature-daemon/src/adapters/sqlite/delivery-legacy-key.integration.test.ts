import { expect, test } from "bun:test";
import { parseSeatId } from "#kernel/seat-id.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { withSchema21Store } from "./_schema-21-store.ts";
import { createDeliveryRepositorySqlite } from "./delivery.sqlite.ts";
import { openSeatdDatabase } from "./seatd-database.ts";

test("a queued legacy key stays ambiguous after an update and never claims a managed receipt", () => {
  const delivery = {
    messageId: "waiting",
    recipient: "builder",
    idempotencyKey: "k",
    state: "queued",
    enqueuedAt: 1000,
  } as const;
  withSchema21Store({ episodes: [], deliveries: [delivery] }, (path) => {
    using seatd = openSeatdDatabase({ path });
    const repository = createDeliveryRepositorySqlite({ database: seatd.database });
    const old = repository.get(delivery.messageId);
    const seat = parseSeatName(delivery.recipient);
    const episode = parseSeatId("seat_17");
    if (old === undefined || !seat.ok || episode === undefined) {
      throw new Error("missing migrated delivery or invalid address");
    }
    repository.update({ ...old, attempts: 1 });
    expect(repository.legacyMessageId(seat.value, "k")).toBe("waiting");
    expect(repository.findManaged(episode, "k")).toBeUndefined();
    expect(repository.findByIdempotency(seat.value, "k")).toMatchObject({ attempts: 1 });
  });
});
