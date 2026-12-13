import { expect, test } from "bun:test";
import { parseSeatId } from "#kernel/seat-id.ts";
import { type CreateRepository, deliveryFor, seatName } from "./_delivery-contract-fixtures.ts";
import type { StoredDelivery } from "./delivery.types.ts";

function defineManagedTests(create: CreateRepository): void {
  test("a managed receipt belongs to the episode and key alone, apart from caller keys", () => {
    const repository = create();
    const recipientEpisode = parseSeatId("seat_17");
    const next = parseSeatId("seat_18");
    if (recipientEpisode === undefined || next === undefined) {
      throw new Error("expected valid episode ids");
    }
    const row = { ...deliveryFor("managed", "builder", { idempotencyKey: "brief" }), recipientEpisode };
    repository.insert({ ...row, messageId: "caller" });
    expect(repository.findManaged(recipientEpisode, "brief")).toBeUndefined();
    repository.insert({ ...row, isManaged: true });
    repository.insert({ ...row, isManaged: true, messageId: "next", recipientEpisode: next });
    const renamed = { ...row, isManaged: true, messageId: "again", recipient: seatName("packager") };
    expect(() => repository.insert(renamed)).toThrow();
    expect(repository.findManaged(recipientEpisode, "brief")?.messageId).toBe("managed");
    expect(repository.findManaged(next, "brief")?.messageId).toBe("next");
    expect(repository.findByIdempotency(renamed.recipient, "brief", renamed)?.messageId).toBe("managed");
    expect(repository.findByIdempotency(row.recipient, "brief", row)?.messageId).toBe("caller");
  });
}

function defineChannelPacingTests(create: CreateRepository): void {
  test("episode and name rows share one native lane without including neighboring names", () => {
    const repository = create();
    const recipient = seatName("worker-*");
    const recipientEpisode = parseSeatId("seat_17");
    const pinned: StoredDelivery = {
      ...deliveryFor("pinned", recipient, { state: "actuated", idempotencyKey: "brief" }),
      delivery: "channel",
      recipientEpisode,
    };
    repository.insert(pinned);
    repository.insert({ ...pinned, messageId: "neighbor", recipient: seatName("worker-*0") });
    repository.insert({ ...pinned, messageId: "named", recipientEpisode: undefined });
    expect(repository.findByIdempotency(recipient, "brief", pinned)?.messageId).toBe("pinned");
    expect(repository.findByIdempotency(recipient, "brief")?.messageId).toBe("named");
    expect(repository.listForRecipient(recipient).map((row) => row.messageId)).toEqual(["pinned", "named"]);
    expect(repository.channelPacingOf(recipient).outstanding).toBe(2);
    repository.update({ ...pinned, state: "confirmed" });
    expect(repository.channelPacingOf(recipient).receipt?.text).toBe(pinned.text);
  });

  test("native pacing uses the last receipt time rather than delivery enqueue order", () => {
    const repository = create();
    repository.insert({
      ...deliveryFor("msg-enqueued-last", "builder-a", { state: "confirmed", enqueuedAt: 3000 }),
      delivery: "channel",
      text: "host: earlier receipt",
      updatedAt: 4000,
    });
    repository.insert({
      ...deliveryFor("msg-late-receipt", "builder-a", { state: "confirmed", enqueuedAt: 1000 }),
      delivery: "channel",
      text: "host: late receipt",
      updatedAt: 5000,
    });
    repository.insert({
      ...deliveryFor("msg-receipt-tie", "builder-a", { state: "confirmed", enqueuedAt: 2000 }),
      delivery: "channel",
      text: "host: latest same-time receipt",
      updatedAt: 5000,
    });
    repository.insert({
      ...deliveryFor("msg-waiting", "builder-a", { state: "actuated", enqueuedAt: 4000 }),
      delivery: "channel",
    });
    repository.insert({
      ...deliveryFor("msg-terminal", "builder-a", { state: "confirmed", enqueuedAt: 5000 }),
      delivery: "terminal",
      text: "host: terminal receipt",
      updatedAt: 9000,
    });

    expect(repository.channelPacingOf(seatName("builder-a"))).toEqual({
      outstanding: 1,
      receipt: { text: "host: latest same-time receipt", at: 5000 },
    });
  });
}

export { defineChannelPacingTests, defineManagedTests };
