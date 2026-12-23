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

  test("a named key auto-pinned to a live run stays in the named namespace, apart from explicit episode keys", () => {
    const repository = create();
    const recipient = seatName("builder");
    const recipientEpisode = parseSeatId("seat_17");
    if (recipientEpisode === undefined) {
      throw new Error("expected valid episode id");
    }
    const explicit: StoredDelivery = {
      ...deliveryFor("explicit", recipient, { idempotencyKey: "k1" }),
      recipientEpisode,
    };
    const autoPinned: StoredDelivery = {
      ...deliveryFor("named-pinned", recipient, { idempotencyKey: "k1" }),
      recipientEpisode,
      isNamedKey: true,
    };
    repository.insert(explicit);
    repository.insert(autoPinned);

    expect(repository.findByIdempotency(recipient, "k1", { recipientEpisode })?.messageId).toBe("explicit");
    expect(repository.findByIdempotency(recipient, "k1")?.messageId).toBe("named-pinned");
    expect(
      repository.findByIdempotency(recipient, "k1", { recipientEpisode, isNamedKey: true })?.messageId,
    ).toBe("named-pinned");
    expect(repository.get("named-pinned")?.idempotencyKey).toBe("k1");
    expect(repository.get("named-pinned")?.isNamedKey).toBe(true);

    // Updating the auto-pinned row keeps its named-key namespace intact.
    repository.update({ ...autoPinned, state: "confirmed" });
    expect(repository.findByIdempotency(recipient, "k1")?.state).toBe("confirmed");
    expect(repository.findByIdempotency(recipient, "k1", { recipientEpisode })?.messageId).toBe("explicit");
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

  defineReceiptOrderTests(create);
}

function defineReceiptOrderTests(create: CreateRepository): void {
  test("native pacing tracks the selected session's outstanding send and latest receipt, not enqueue order", () => {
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
    const waiting: StoredDelivery = {
      ...deliveryFor("msg-waiting", "builder-a", { state: "actuating", enqueuedAt: 4000 }),
      delivery: "channel",
      nativeSessionId: "selected-peer-session",
    };
    repository.insert(waiting);
    const peer = seatName("builder-b");
    repository.insert({ ...waiting, recipient: peer, messageId: "msg-peer", state: "actuated" });
    expect(repository.channelPacingOf(peer)).toEqual({ outstanding: 1 });
    expect(repository.channelPacingOf(waiting.recipient).outstanding).toBe(0);
    const sent: StoredDelivery = { ...waiting, state: "actuated", updatedAt: 6000 };
    repository.update(sent);
    expect(repository.get(sent.messageId)).toEqual(sent);
    expect(repository.channelPacingOf(peer)).toEqual({ outstanding: 1 });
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
    repository.update({ ...sent, state: "confirmed", updatedAt: 7000 });
    expect(repository.channelPacingOf(waiting.recipient)).toEqual({
      outstanding: 0,
      receipt: { text: waiting.text, at: 7000 },
    });
  });
}

export { defineChannelPacingTests, defineManagedTests };
