import { describe, expect, test } from "bun:test";
import { builderA, frameHash, outboxOnDisk, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld, cycleFailures, type MessagingWorld } from "./_messaging-world.ts";

// What the messaging service does over the real seat, screen and submit services when a seat's input holds text
// at a row's turn: a draft someone is writing, or a message the program moved back. The row waits with nothing
// typed for as long as the text stays, says what it waits for, and goes once the input is empty.

const DRAFT = "a draft the operator left";
/** Far longer than any wait of the daemon's own. */
const AN_HOUR_MS = 3_600_000;

/** What `deliveryStatus` says the message waits for. */
function waitsFor(world: MessagingWorld, messageId: string): string | undefined {
  const row = world.messaging.deliveryStatus(messageId);
  if (row === undefined) {
    throw new Error("the outbox lost the message");
  }
  return world.messaging.waitReasonOf(row);
}

describe("a message to a seat whose input holds a draft", () => {
  test("holds only this seat's queue for as long as the draft stays, and releases it in order when the draft goes", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    world.terminal("builder-a").holdDraft(DRAFT);
    const drawnBefore = frameHash(world, builderA);
    const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
    const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });
    const other = accepted(world.messaging, { recipient: "builder-b", text: "elsewhere" });

    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(waitsFor(world, first.messageId)).toBe("draft-in-input");
    expect(waitsFor(world, second.messageId)).toBeUndefined();
    expect(world.outbox.get(other.messageId)?.state).toBe("actuated");
    world.clock.advance(AN_HOUR_MS);
    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(world.typed("builder-a")).toBe("");
    expect(frameHash(world, builderA)).toBe(drawnBefore);

    world.terminal("builder-a").holdDraft("");
    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("actuated");
    expect(waitsFor(world, first.messageId)).toBeUndefined();
    expect(pastes(world)).toEqual([
      "builder-b: host: elsewhere",
      "builder-a: host: first",
      "builder-a: host: second",
    ]);
  });
});

describe("a draft or a starting program that shows as a message is about to be typed", () => {
  test("puts the message back in its queue, and it is typed once the input is free, exactly once", async () => {
    for (const [reason, cover, clear] of [
      ["draft-in-input", "holdDraft", "holdDraft"],
      ["input-not-shown", "startUp", "finishStarting"],
    ] as const) {
      const world = await createMessagingWorld(["builder-a"]);
      const terminal = world.terminal("builder-a");
      const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
      const behind = accepted(world.messaging, { recipient: "builder-a", text: "and this" });
      // The input was free when the turn began, and the closed loop finds it taken.
      world.transcripts.beforeNextRead(() => terminal[cover](DRAFT));
      await world.pumpThrough();
      expect(world.outbox.get(messageId)?.state, reason).toBe("queued");
      expect(waitsFor(world, messageId), reason).toBe(reason);
      expect(world.outbox.get(behind.messageId)?.state, reason).toBe("queued");
      expect(world.typed("builder-a"), reason).toBe("");

      world.clock.advance(AN_HOUR_MS);
      await world.pumpThrough();
      expect(world.outbox.get(messageId)?.state, reason).toBe("queued");

      terminal[clear]("");
      await world.pumpThrough();
      await world.pumpThrough();
      expect(pastes(world), reason).toEqual(["builder-a: host: hello world", "builder-a: host: and this"]);
    }
  });
});

describe("the messages behind one that waits on a draft", () => {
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

describe("a message that waits behind a dialog and then a draft", () => {
  test("names whichever stands in its way now, and goes once neither does", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const terminal = world.terminal("builder-a");
    terminal.showModal();
    const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    await world.pumpThrough();
    expect(waitsFor(world, messageId)).toBe("modal-held");

    world.clock.advance(AN_HOUR_MS);
    terminal.clearModal();
    terminal.holdDraft(DRAFT);
    await world.pumpThrough();
    expect(waitsFor(world, messageId)).toBe("draft-in-input");

    // A dialog that shows again over the draft holds the message on, however long each has stood.
    world.clock.advance(AN_HOUR_MS);
    terminal.showModal();
    await world.pumpThrough();
    expect(waitsFor(world, messageId)).toBe("modal-held");
    expect(world.typed("builder-a")).toBe("");

    terminal.clearModal();
    terminal.holdDraft("");
    await world.pumpThrough();
    expect(world.outbox.get(messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: hello world"]);
  });
});

describe("an intent write that fails once a dialog was answered", () => {
  test("leaves the message held with nothing typed, and it goes once the outbox can be written", async () => {
    const { outbox, faults } = outboxOnDisk();
    const world = await createMessagingWorld(["builder-a"], { openOutbox: () => outbox });
    const terminal = world.terminal("builder-a");
    terminal.showModal();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    await world.pumpThrough();

    terminal.clearModal();
    faults.isRefusingWrites = true;
    expect(await cycleFailures(world.pump())).toEqual(["the outbox cannot be written"]);
    faults.isRefusingWrites = false;
    expect(world.typed("builder-a")).toBe("");
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuating");

    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: hello world"]);
  });
});
