import { expect, test } from "bun:test";
import {
  DRAFT_IN_COMPOSER,
  DRAFT_IN_INPUT,
  INPUT_HIDDEN,
  INPUT_NOT_SHOWN,
  SCREEN_HOLDS_TEXT,
  UNSTYLED_COMPOSER,
  UNSTYLED_INPUT_BOX,
} from "#features/messaging/delivery.policy.ts";
import { harness, queuedRow, replyOf } from "./_dispatch-world.ts";

// The two facts a `deliveryStatus` reply adds to the outbox row, which a caller reads instead of the reason's words:
// how the message travels, and the kind of a failure that sent the seat no key.

test("deliveryStatus resolves terminal routes only for a live seat and keeps each failure classification", async () => {
  const world = harness();
  const kinds = [
    [DRAFT_IN_INPUT, "draft-in-input"],
    [UNSTYLED_INPUT_BOX, "draft-in-input"],
    [DRAFT_IN_COMPOSER, "draft-in-composer"],
    [UNSTYLED_COMPOSER, "draft-in-composer"],
    [SCREEN_HOLDS_TEXT, "screen-holds-text"],
    [INPUT_HIDDEN, "input-hidden"],
    [INPUT_NOT_SHOWN, "input-not-shown"],
    ["modal-held", null],
  ] as const;
  const deliveries = kinds.map(([failureReason, failureKind], index) => {
    const messageId = `failed-${index}`;
    world.features.deliveries.insert({ ...queuedRow(), messageId, state: "failed", failureReason });
    return { messageId, failureKind };
  });
  world.features.deliveries.insert({ ...queuedRow(), messageId: "message-typed" });
  world.features.deliveries.insert({ ...queuedRow(), messageId: "message-channel", delivery: "channel" });
  for (const [label, route] of [
    ["absent", null],
    ["live", "terminal"],
  ] as const) {
    if (label === "live") {
      await world.features.spawnSeat("builder-a");
    }
    for (const { messageId, failureKind } of [
      ...deliveries,
      { messageId: "message-typed", failureKind: null },
    ]) {
      const row = replyOf(await world.run("deliveryStatus", { messageId }));
      expect(row, `${label}: ${messageId}`).toMatchObject({ route, failureKind });
    }
    const channel = replyOf(await world.run("deliveryStatus", { messageId: "message-channel" }));
    expect(channel, label).toMatchObject({ route: "channel", failureKind: null });
  }
});
