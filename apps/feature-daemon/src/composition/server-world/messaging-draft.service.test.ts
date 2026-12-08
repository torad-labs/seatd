import { describe, expect, test } from "bun:test";
import { builderA, frameHash, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld } from "./_messaging-world.ts";

// What the messaging service does over the real seat, screen and submit services when a seat's input is not
// empty at a row's turn: nothing is typed, and the row fails with the reason that says why.

/** How long into the closed loop's wait a program's input box goes from the screen, in the test that hides it. */
const DRAFT_HIDDEN_AFTER_MS = 500;

describe("messaging service over a seat whose input holds text", () => {
  test("a seat whose input holds a draft at the row's turn fails the row, is sent no byte, and keeps the draft as it was", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").holdDraft("a draft the operator left");
    const drawnBefore = frameHash(world, builderA);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe("draft in the input box: nothing pasted");
    expect(pastes(world)).toEqual([]);
    expect(world.typed("builder-a")).toBe("");
    expect(frameHash(world, builderA)).toBe(drawnBefore);
    const shown = world.features.screens.readFrame(builderA);
    expect(shown.ok && shown.value.frame).toContain("a draft the operator left");
  });

  test("a seat whose input box goes from the screen while a draft holds the input fails the row as hidden, with no byte sent", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const terminal = world.terminal("builder-a");
    terminal.holdDraft("a draft the operator left");
    world.clock.setTimer(DRAFT_HIDDEN_AFTER_MS, () => terminal.startUp());
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe("input box hidden: nothing pasted");
    expect(pastes(world)).toEqual([]);
    expect(world.typed("builder-a")).toBe("");
  });
});
