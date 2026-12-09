import { describe, expect, test } from "bun:test";
import { INPUT_NOT_SHOWN, INPUT_WAIT_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import { accepted, createMessagingWorld } from "./_messaging-world.ts";

/** When a dialog shows over a program that is starting, and when it is answered. */
const DIALOG = { shownAt: 1000, answeredAt: 15_000 } as const;

// A message sent to a claude seat whose program has just started, before it draws its input box: on November 17
// a writer seat was sent its task the moment it started, the closed loop cleared an input that was not drawn
// yet, never saw it empty, and failed the message two seconds later, before Claude Code could take it.

describe("a message to a seat whose program has not drawn its input box yet", () => {
  test("waits queued with nothing typed, and is pasted once the box shows", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").startUp();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "your task" });

    await world.pumpThrough();
    world.clock.advance(INPUT_WAIT_WINDOW_MS - 1);
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("queued");
    expect(world.typed("builder-a")).toBe("");

    world.terminal("builder-a").finishStarting();
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuated");
    expect(world.pasted.map((paste) => paste.text)).toEqual(["host: your task"]);
  });

  test("fails with nothing pasted once the box has stayed away for the whole window", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    world.terminal("builder-a").startUp();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "your task" });

    await world.pumpThrough();
    world.clock.advance(INPUT_WAIT_WINDOW_MS);
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(INPUT_NOT_SHOWN);
    expect(world.typed("builder-a")).toBe("");
  });

  test("holds back the messages behind it to the same seat, in order, and not another seat's", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b"]);
    world.terminal("builder-a").startUp();
    const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
    const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });
    const other = accepted(world.messaging, { recipient: "builder-b", text: "elsewhere" });

    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(world.outbox.get(other.messageId)?.state).toBe("actuated");

    world.terminal("builder-a").finishStarting();
    await world.pumpThrough();
    expect(world.pasted.map((paste) => `${paste.seat}: ${paste.text}`)).toEqual([
      "builder-b: host: elsewhere",
      "builder-a: host: first",
      "builder-a: host: second",
    ]);
  });
});

describe("a dialog over a program that has not drawn its input box yet", () => {
  test("counts the time a dialog shows: a box still away on a look after the window fails the message", async () => {
    const world = await createMessagingWorld(["builder-a"]);
    const terminal = world.terminal("builder-a");
    terminal.startUp();
    const sent = accepted(world.messaging, { recipient: "builder-a", text: "your task" });
    await world.pumpThrough();

    world.clock.advance(DIALOG.shownAt);
    terminal.showModal();
    await world.pumpThrough();
    world.clock.advance(DIALOG.answeredAt - DIALOG.shownAt);
    terminal.clearModal();
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("actuating");

    world.clock.advance(INPUT_WAIT_WINDOW_MS - DIALOG.answeredAt);
    await world.pumpThrough();
    expect(world.outbox.get(sent.messageId)?.state).toBe("failed");
    expect(world.outbox.get(sent.messageId)?.failureReason).toBe(INPUT_NOT_SHOWN);
    expect(world.typed("builder-a")).toBe("");
  });
});
