import { describe, expect, test } from "bun:test";
import { message, queueWorld } from "./_turn-queue-world.ts";

const MICROTASK_TURNS = 50;

/** Lets the work that can run without the held entry finishing run. */
async function turns(): Promise<void> {
  for (let turn = 0; turn < MICROTASK_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

describe("a seat that ends while a message goes in", () => {
  test("an entry that had begun typing is uncertain, a message never started is refused, and an entered one is unconfirmed", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m0", "earlier"), caller);
    const release = world.entry.holdNextEntry();
    world.queue.receive(message("m1", "in flight"), caller);
    world.queue.receive(message("m2", "never started"), caller);
    await turns();

    world.queue.seatEnded("seat-gone");
    release();
    await world.settle();

    expect(caller.receiptsOf("m0")).toEqual(["accepted", "entering", "entered", "unconfirmed"]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "uncertain"]);
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "refused"]);
    expect(caller.heard.find((answer) => "reason" in answer && answer.receipt === "uncertain")).toMatchObject(
      {
        id: "m1",
        reason: "seat-gone",
      },
    );
    expect(
      caller.heard.find((answer) => "id" in answer && answer.id === "m2" && answer.receipt === "refused"),
    ).toMatchObject({
      reason: "seat-gone",
    });
  });
});

describe("a seat that ends while a message goes in (2)", () => {
  test("a profile that lost its input box does the same with its own reason, and the late result of the entry changes nothing", async () => {
    const world = queueWorld();
    const caller = world.listener();
    const release = world.entry.holdNextEntry();
    world.queue.receive(message("m1", "in flight"), caller);
    await turns();

    world.queue.seatEnded("no-input-box");
    release({ kind: "entered", isSeatIdle: true });
    await world.settle();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "uncertain"]);
    expect(caller.heard.find((answer) => "reason" in answer && answer.receipt === "uncertain")).toMatchObject(
      {
        reason: "no-input-box",
      },
    );
  });

  test("an entry that learned the seat was gone before it typed anything leaves its message refused", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.end();

    await world.send(message("m1", "too late"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "refused"]);
  });

  test("an entry that learned the seat was gone after typing began leaves it uncertain", async () => {
    const world = queueWorld();
    const caller = world.listener();
    const release = world.entry.holdNextEntry();
    world.queue.receive(message("m1", "in flight"), caller);
    await turns();

    release({ kind: "seatGone" });
    await world.settle();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "uncertain"]);
  });
});

describe("an Enter whose outcome cannot be known", () => {
  test("a box that showed something else after Enter ends uncertain, never refused, and the next message goes", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.confuseNextEntry();

    await world.send(message("m1", "pressed"), caller);
    await world.send(message("m2", "next"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "uncertain"]);
    expect(caller.heard.find((answer) => "reason" in answer && answer.receipt === "uncertain")).toMatchObject(
      {
        reason: "box-changed-after-enter",
      },
    );
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "entering", "entered"]);
  });

  test("an entry that raises an error after typing began is uncertain, and one that raises before is refused entry-failed", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.breakNextEntry();
    await world.send(message("m1", "after typing"), caller);
    world.entry.breakNextEntry({ isBeforeTyping: true });
    await world.send(message("m2", "before typing"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "uncertain"]);
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "refused"]);
    expect(world.logger.errors().length).toBeGreaterThan(0);
  });
});
