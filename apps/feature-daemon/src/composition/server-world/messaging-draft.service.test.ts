import { describe, expect, test } from "bun:test";
import {
  DRAFT_WAIT_WINDOW_MS,
  MODAL_HOLD_WINDOW_MS,
  UNSTYLED_INPUT_BOX,
} from "#features/messaging/delivery.policy.ts";
import { builderA, frameHash, outboxOnDisk, pastes } from "./_messaging-outbox.ts";
import { accepted, createMessagingWorld, cycleFailures } from "./_messaging-world.ts";

// What the messaging service does over the real seat, screen and submit services when a seat's input holds text
// at a row's turn: a draft someone is writing, or a message the program moved back. The row waits with nothing
// typed while the text may still go, and fails with the reason that says why once it has stayed for the window.

const DRAFT = "a draft the operator left";
/** How often a dialog shows over a draft that stays. */
const DIALOG_EVERY_MS = 4000;
/** How long the first dialog shows before it is answered. */
const FIRST_HOLD_MS = 5000;
/** How long a draft is seen before a dialog covers it. */
const DRAFT_SEEN_MS = 1000;

describe("a message to a seat whose input holds a draft", () => {
  test("holds only this seat's queue and releases it in order when the draft clears just before expiry", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    world.terminal("builder-a").holdDraft(DRAFT);
    const drawnBefore = frameHash(world, builderA);
    const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
    const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });
    const other = accepted(world.messaging, { recipient: "builder-b", text: "elsewhere" });

    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(world.outbox.get(other.messageId)?.state).toBe("actuated");
    world.clock.advance(DRAFT_WAIT_WINDOW_MS - 1);
    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(world.typed("builder-a")).toBe("");
    expect(frameHash(world, builderA)).toBe(drawnBefore);

    world.terminal("builder-a").holdDraft("");
    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual([
      "builder-b: host: elsewhere",
      "builder-a: host: first",
      "builder-a: host: second",
    ]);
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

describe("a dialog that shows again after a message waited on a draft", () => {
  test("is a new hold with its own window, never the end of the first one", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const terminal = world.terminal("builder-a");
    terminal.showModal();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuating");

    // The dialog is answered and the input holds a draft: the row waits on the draft, the frame clear of dialogs.
    world.clock.advance(FIRST_HOLD_MS);
    terminal.clearModal();
    terminal.holdDraft(DRAFT);
    await world.pumpThrough();

    // The draft goes and another dialog shows, short of the first hold's window.
    world.clock.advance(MODAL_HOLD_WINDOW_MS - FIRST_HOLD_MS - 1);
    terminal.holdDraft("");
    terminal.showModal();
    await world.pumpThrough();

    // Past the first hold's window, the second dialog has shown for moments only: the row is still held.
    world.clock.advance(FIRST_HOLD_MS);
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuating");
    expect(world.typed("builder-a")).toBe("");

    terminal.clearModal();
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: hello world"]);
  });
});

test("neither repeated dialogs nor a single covering dialog can extend a draft's deadline", async () => {
  const repeated = Array.from(
    { length: DRAFT_WAIT_WINDOW_MS / DIALOG_EVERY_MS },
    () => [DIALOG_EVERY_MS - 1, 1] as const,
  );
  for (const [label, intervals] of [
    ["repeated", repeated],
    ["covering", [[DRAFT_SEEN_MS, DRAFT_WAIT_WINDOW_MS - DRAFT_SEEN_MS]]],
  ] as const) {
    const world = await createMessagingWorld(["builder-a"]);
    const terminal = world.terminal("builder-a");
    terminal.holdDraft(DRAFT);
    const { messageId } = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    await world.pumpThrough();
    for (const [clearMs, coveredMs] of intervals) {
      world.clock.advance(clearMs);
      terminal.showModal();
      await world.pumpThrough();
      expect(world.outbox.get(messageId)?.state, label).not.toBe("failed");
      world.clock.advance(coveredMs);
      terminal.clearModal();
      await world.pumpThrough();
    }
    expect(world.outbox.get(messageId), label).toMatchObject({
      state: "failed",
      failureReason: UNSTYLED_INPUT_BOX,
    });
    expect(world.typed("builder-a"), label).toBe("");
  }
});

describe("an intent write that fails once a dialog was answered", () => {
  test("leaves the message held with nothing typed, and a dialog that shows next is still a new hold", async () => {
    const { outbox, faults } = outboxOnDisk();
    const world = await createMessagingWorld(["builder-a"], { openOutbox: () => outbox });
    const terminal = world.terminal("builder-a");
    terminal.showModal();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "hello world" });
    await world.pumpThrough();

    world.clock.advance(FIRST_HOLD_MS);
    terminal.clearModal();
    faults.isRefusingWrites = true;
    expect(await cycleFailures(world.pump())).toEqual(["the outbox cannot be written"]);
    faults.isRefusingWrites = false;
    expect(world.typed("builder-a")).toBe("");

    // Past the first hold's window another dialog shows: it has shown for moments only, so the row is held on.
    world.clock.advance(MODAL_HOLD_WINDOW_MS);
    terminal.showModal();
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuating");

    terminal.clearModal();
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
    expect(pastes(world)).toEqual(["builder-a: host: hello world"]);
  });
});
