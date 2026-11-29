import { describe, expect, test } from "bun:test";
import { message, queueWorld, TICK_MS } from "./_turn-queue-world.ts";
import { WATCH_CONFIRMED_BOUND_MS } from "./turn-queue-watch.service.ts";

/** The bound as whole ticks of the watch's once-a-second look, so the tests move in the watch's own pace. */
const BOUND_TICKS: number = WATCH_CONFIRMED_BOUND_MS / TICK_MS;

/** Ticks past a point of interest, enough that anything written in them has been written. */
const PAST_TICKS: number = 10;

/** A box that holds something other than the message's words, as a program that folded or kept them does. */
const STUCK_BOX = "[Pasted text #1]";

describe("a watch whose box never clears", () => {
  test("ends unconfirmed once the bound has passed, with the reason and the detail", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "words for a stuck box"), caller);
    world.entry.setBox(STUCK_BOX);

    await world.tick(BOUND_TICKS);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "unconfirmed"]);
    expect(
      caller.heard.find((answer) => "id" in answer && answer.id === "m1" && answer.receipt === "unconfirmed"),
    ).toMatchObject({
      reason: "box-never-cleared",
      detail: expect.stringContaining("the words were seen enter the box"),
    });
  });

  test("does not fire before the bound has passed", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "words for a stuck box"), caller);
    world.entry.setBox(STUCK_BOX);

    await world.tick(BOUND_TICKS - 1);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
  });
});

describe("a watch whose box never clears (2)", () => {
  test("a box that cleared after the enter keeps the watch open past the bound: a long turn is not unconfirmed", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "into a long turn"), caller);

    // The first look sees the box clear: the turn took the words and is running long.
    await world.tick();
    // The box re-fills with a draft of his own and never clears again, past the bound.
    world.entry.setBox("his own draft");
    await world.tick(BOUND_TICKS);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
    const watcher = world.listener();
    await world.send({ kind: "pending" }, watcher);
    expect(watcher.heard.at(-1)).toEqual({ pending: true, receipt: "done", count: 1 });

    // The watch still ends the way it always did, once the seat is idle with an empty box.
    world.entry.setBox("");
    world.entry.finishTurn();
    await world.tick();
    expect(caller.receiptsOf("m1").at(-1)).toBe("settled");
  });

  test("a dialog that holds the text after Enter is never unconfirmed, however long it sits", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.openDialogOnNextEnter();

    await world.send(message("m1", "hello"), caller);
    await world.tick(BOUND_TICKS + PAST_TICKS);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);

    world.entry.showQuestion(false);
    world.entry.setActivity("working");
    await world.tick();
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered"]);

    // The bound begins at the judged enter, not at the message's start, and the box it sees is clear.
    await world.tick(BOUND_TICKS);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered"]);
  });
});

describe("a watch whose box never clears (3)", () => {
  test("unconfirmed is written once, ends the watch, and a status afterwards replays it without following", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "once"), caller);
    world.entry.setBox(STUCK_BOX);
    await world.tick(BOUND_TICKS);

    expect(caller.receiptsOf("m1").filter((receipt) => receipt === "unconfirmed")).toHaveLength(1);
    await world.tick(PAST_TICKS);
    expect(caller.receiptsOf("m1").filter((receipt) => receipt === "unconfirmed")).toHaveLength(1);

    const later = world.listener();
    await world.send({ kind: "status", id: "m1" }, later);
    expect(later.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "unconfirmed"]);

    const watcher = world.listener();
    await world.send({ kind: "pending" }, watcher);
    expect(watcher.heard).toEqual([{ pending: true, receipt: "done", count: 0 }]);
  });

  test("losing a seat before the bound ends its watch with unconfirmed seat-gone", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m0", "entered earlier"), caller);
    world.entry.setBox(STUCK_BOX);
    await world.tick();
    await world.send(message("m1", "never started"), caller);
    await world.tick(PAST_TICKS);

    world.entry.end();
    world.queue.seatEnded("seat-gone");
    await world.settle();
    await world.tick(BOUND_TICKS);

    expect(
      caller.heard.find((answer) => "id" in answer && answer.id === "m1" && answer.receipt === "refused"),
    ).toMatchObject({ reason: "seat-gone" });
    expect(caller.receiptsOf("m0")).toEqual(["accepted", "entering", "entered", "unconfirmed"]);
    expect(caller.heard.at(-2)).toEqual({ id: "m0", receipt: "unconfirmed", reason: "seat-gone" });
  });
});
