import { describe, expect, test } from "bun:test";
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

describe("a delivery row's route and failure kind", () => {
  test("a failure that sent the seat no key is named by its kind, and any other failure by none", async () => {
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
    for (const [index, [failureReason, failureKind]] of kinds.entries()) {
      const messageId = `message-${index}-${failureKind}`;
      world.features.deliveries.insert({ ...queuedRow(), messageId, state: "failed", failureReason });
      const row = replyOf(await world.run("deliveryStatus", { messageId }));
      expect(row.failureKind).toBe(failureKind);
    }
  });

  test("a message for the program's own channel says so, and one for a running terminal seat is typed", async () => {
    const world = harness();
    world.features.deliveries.insert({ ...queuedRow(), messageId: "message-typed" });
    world.features.deliveries.insert({ ...queuedRow(), messageId: "message-channel", delivery: "channel" });
    const routeOf = async (messageId: string): Promise<unknown> =>
      replyOf(await world.run("deliveryStatus", { messageId })).route;

    // Before its seat runs, a typed message cannot be told from a pipe seat's line; the channel is on the row.
    expect(await routeOf("message-typed")).toBeNull();
    expect(await routeOf("message-channel")).toBe("channel");

    await world.features.spawnSeat("builder-a");
    expect(await routeOf("message-typed")).toBe("terminal");
    expect(await routeOf("message-channel")).toBe("channel");
  });
});
