import { describe, expect, test } from "bun:test";
import { INPUT_NOT_SHOWN, INPUT_WAIT_WINDOW_MS } from "#features/messaging/delivery.policy.ts";
import { accepted, createMessagingWorld } from "./_messaging-world.ts";

/** When a dialog shows over a program that is starting, and when it is answered. */
const DIALOG = { shownAt: 1000, answeredAt: 15_000 } as const;

// A message sent to a claude seat whose program has just started, before it draws its input box: on November 17
// a writer seat was sent its task the moment it started, the closed loop cleared an input that was not drawn
// yet, never saw it empty, and failed the message two seconds later, before Claude Code could take it.

describe("a message to a seat whose program has not drawn its input box yet", () => {
  test("only the seat still missing its box at the deadline fails; the other queues run in order", async () => {
    const world = await createMessagingWorld(["builder-a", "builder-b", "builder-c"]);
    world.terminal("builder-a").startUp();
    world.terminal("builder-c").startUp();
    const absent = accepted(world.messaging, { recipient: "builder-c", text: "your task" });
    const first = accepted(world.messaging, { recipient: "builder-a", text: "first" });
    const second = accepted(world.messaging, { recipient: "builder-a", text: "second" });
    const other = accepted(world.messaging, { recipient: "builder-b", text: "elsewhere" });

    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.outbox.get(second.messageId)?.state).toBe("queued");
    expect(world.outbox.get(other.messageId)?.state).toBe("actuated");

    world.clock.advance(INPUT_WAIT_WINDOW_MS - 1);
    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("queued");
    expect(world.typed("builder-a")).toBe("");

    expect(world.outbox.get(absent.messageId)?.state).toBe("queued");
    world.terminal("builder-a").finishStarting();
    await world.pumpThrough();
    expect(world.outbox.get(first.messageId)?.state).toBe("actuated");
    expect(world.pasted.map((paste) => `${paste.seat}: ${paste.text}`)).toEqual([
      "builder-b: host: elsewhere",
      "builder-a: host: first",
      "builder-a: host: second",
    ]);

    world.clock.advance(1);
    await world.pumpThrough();
    expect(world.outbox.get(absent.messageId)).toMatchObject({
      state: "failed",
      failureReason: INPUT_NOT_SHOWN,
    });
    expect(world.typed("builder-c")).toBe("");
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
