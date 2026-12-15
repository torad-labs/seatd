import { describe, expect, test } from "bun:test";
import { message, queueWorld } from "./_turn-queue-world.ts";

/*
 * A run that recorded its Done is ending: a new message through the seat's inbox is refused `seat-closing` and never
 * typed or stored, while a message the queue already took answers as it did.
 */

describe("an inbox whose run recorded its Done", () => {
  test("refuses a new message as seat-closing, types nothing, and keeps no row of it", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.setClosing(true);

    await world.send(message("m1", "one more thing"), caller);

    expect(caller.heard).toEqual([
      {
        id: "m1",
        receipt: "refused",
        reason: "seat-closing",
        detail: "the seat's run recorded its Done and is ending; nothing was typed",
      },
    ]);
    expect(world.entry.entered()).toEqual([]);
    expect(world.inbox.find(world.seat, "m1")).toBeUndefined();
  });

  test("answers a message it took before the Done as it did, rather than refusing it", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "Ship it"), caller);
    const before = caller.receiptsOf("m1");
    world.setClosing(true);

    const again = world.listener();
    await world.send(message("m1", "Ship it"), again);

    expect(again.receiptsOf("m1")).not.toContain("refused");
    expect(again.receiptsOf("m1").at(-1)).toBe(before.at(-1));
  });
});

describe("an inbox message and the run's current work", () => {
  test("a new message is the run's latest input and clears its work; a replay or a refusal does not", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.setWork("task-1");
    await world.send(message("m1", "Ship it"), caller);
    expect(caller.receiptsOf("m1")[0]).toBe("accepted");
    expect(world.work()).toBeUndefined();

    world.setWork("task-2");
    await world.send(message("m1", "Ship it"), world.listener());
    expect(world.work()).toBe("task-2");

    world.setClosing(true);
    await world.send(message("m2", "one more thing"), world.listener());
    expect(world.work()).toBe("task-2");
  });
});
