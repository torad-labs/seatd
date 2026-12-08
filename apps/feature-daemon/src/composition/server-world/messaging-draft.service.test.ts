import { describe, expect, test } from "bun:test";
import { DRAFT_IN_INPUT, DRAFT_WAIT_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import { builderA, frameHash, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld } from "./_messaging-world.ts";

// What the messaging service does over the real seat, screen and submit services when a seat's input holds text
// at a row's turn: a draft someone is writing, or a message the program moved back. The row waits with nothing
// typed while the text may still go, and fails with the reason that says why once it has stayed for the window.

const DRAFT = "a draft the operator left";

describe("a message to a seat whose input holds a draft", () => {
  test("waits queued with no byte sent and the draft as it was, and is pasted once the draft is gone", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").holdDraft(DRAFT);
    const drawnBefore = frameHash(world, builderA);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pumpThrough();
    world.clock.advance(DRAFT_WAIT_WINDOW_MS - 1);
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("queued");
    expect(world.typed("builder-a")).toBe("");
    expect(frameHash(world, builderA)).toBe(drawnBefore);

    world.terminal("builder-a").holdDraft("");
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: hello world"]);
  });

  test("fails once the draft has stayed for the whole window, with no byte sent and the draft as it was", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").holdDraft(DRAFT);
    const drawnBefore = frameHash(world, builderA);
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });

    await world.pumpThrough();
    world.clock.advance(DRAFT_WAIT_WINDOW_MS);
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(DRAFT_IN_INPUT);
    expect(pastes(world)).toEqual([]);
    expect(world.typed("builder-a")).toBe("");
    expect(frameHash(world, builderA)).toBe(drawnBefore);
    const shown = world.features.screens.readFrame(builderA);
    expect(shown.ok && shown.value.frame).toContain(DRAFT);
  });
});

describe("the messages behind one that waits on a draft", () => {
  test("are held back to the same seat, in order, and not another seat's", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    world.terminal("builder-a").holdDraft(DRAFT);
    const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
    const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });
    const other = accepted(world.messaging, { recipient: "builder-b", text: "elsewhere" });

    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(world.outbox.get(other.messageId)?.state).toBe("actuated");

    world.terminal("builder-a").holdDraft("");
    await world.pumpThrough();
    expect(pastes(world)).toEqual([
      "builder-b: host: elsewhere",
      "builder-a: host: first",
      "builder-a: host: second",
    ]);
  });

  test("follow a message typed and entered that its program is slow to take, which is no draft to them: both arrive, in order", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").ignoreEnter(1);
    const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
    const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });

    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("actuated");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(pastes(world)).toEqual(["builder-a: host: first"]);

    // The program takes the first message late, as a busy one does, and its input is empty again.
    world.terminal("builder-a").holdDraft("");
    await world.pumpThrough();
    expect(world.outbox.get(second.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: first", "builder-a: host: second"]);
  });
});
