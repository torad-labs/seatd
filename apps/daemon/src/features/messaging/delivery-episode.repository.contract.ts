import { expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { parseSeatId } from "#kernel/seat-id.ts";
import { type CreateRepository, deliveryFor } from "./_delivery-contract-fixtures.ts";
import type { StoredDelivery } from "./delivery.types.ts";

function defineManagedTests(create: CreateRepository): void {
  test("the same key identifies independent managed, explicit and auto-pinned receipts", () => {
    const repository = create();
    const recipientEpisode = parseSeatId("seat_17");
    const next = parseSeatId("seat_18");
    if (recipientEpisode === undefined || next === undefined) {
      throw new Error("expected valid episode ids");
    }
    const row = { ...deliveryFor("explicit", "builder", { idempotencyKey: "brief" }), recipientEpisode };
    repository.insert(row);
    expect(repository.findManaged(recipientEpisode, "brief")).toBeUndefined();
    expect(repository.legacyMessageId(row.recipient, "brief")).toBeUndefined();
    repository.insert({ ...row, isManaged: true, messageId: "managed" });
    repository.insert({ ...row, isManaged: true, messageId: "next", recipientEpisode: next });
    const renamed = { ...row, isManaged: true, messageId: "again", recipient: seatNamed("packager") };
    expect(() => repository.insert(renamed)).toThrow();
    expect(repository.findManaged(recipientEpisode, "brief")?.messageId).toBe("managed");
    expect(repository.findManaged(next, "brief")?.messageId).toBe("next");
    expect(repository.findByIdempotency(renamed.recipient, "brief", renamed)?.messageId).toBe("managed");
    const { recipient } = row;
    // An explicit key belongs to its episode: the next episode's, or another key, is another message.
    repository.insert({ ...row, messageId: "explicit-next", recipientEpisode: next });
    repository.insert({ ...row, messageId: "other-key", idempotencyKey: "later" });
    expect(repository.findByIdempotency(recipient, "brief", { recipientEpisode: next })?.messageId).toBe(
      "explicit-next",
    );
    expect(repository.findByIdempotency(recipient, "later", { recipientEpisode })?.messageId).toBe(
      "other-key",
    );
    const autoPinned: StoredDelivery = { ...row, messageId: "named-pinned", isNamedKey: true };
    repository.insert(autoPinned);

    expect(repository.findByIdempotency(recipient, "brief", { recipientEpisode })?.messageId).toBe(
      "explicit",
    );
    expect(repository.findByIdempotency(recipient, "brief")?.messageId).toBe("named-pinned");
    expect(
      repository.findByIdempotency(recipient, "brief", { recipientEpisode, isNamedKey: true })?.messageId,
    ).toBe("named-pinned");
    expect(repository.get("named-pinned")).toEqual(autoPinned);
    // Updating the auto-pinned row keeps its named-key namespace intact.
    repository.update({ ...autoPinned, state: "confirmed" });
    expect(repository.findByIdempotency(recipient, "brief")?.state).toBe("confirmed");
    expect(repository.findManaged(recipientEpisode, "brief")?.messageId).toBe("managed");
    expect(repository.findByIdempotency(recipient, "brief", { recipientEpisode })?.messageId).toBe(
      "explicit",
    );
  });
}

function defineChannelPacingTests(create: CreateRepository): void {
  test("episode and name rows share one native lane without including neighboring names", () => {
    const repository = create();
    const recipient = seatNamed("worker-*");
    const recipientEpisode = parseSeatId("seat_17");
    const pinned: StoredDelivery = {
      ...deliveryFor("pinned", recipient, { state: "actuated", idempotencyKey: "brief" }),
      delivery: "channel",
      recipientEpisode,
    };
    repository.insert(pinned);
    repository.insert({ ...pinned, messageId: "neighbor", recipient: seatNamed("worker-*0") });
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
    const peer = seatNamed("builder-b");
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

    expect(repository.channelPacingOf(seatNamed("builder-a"))).toEqual({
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
