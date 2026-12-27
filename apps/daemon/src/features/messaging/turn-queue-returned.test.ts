import { describe, expect, test } from "bun:test";
import { message, queueWorld } from "./_turn-queue-world.ts";

describe("a message the program moved back into the box", () => {
  test("is answered returned, and a later message is held returned-in-box, never typed in front of it", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "first thought"), caller);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);

    world.entry.moveQueuedBack();
    await world.tick();
    const watcher = world.listener();
    await world.send({ kind: "pending" }, watcher);
    expect(watcher.receiptsOf("m1")).toEqual(["accepted", "entering", "returned"]);
    expect(watcher.heard.at(-1)).toEqual({ pending: true, receipt: "done", count: 1 });

    await world.send(message("m2", "second thought"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "returned"]);
    expect(caller.heldOf("m2")).toEqual([expect.objectContaining({ reason: "returned-in-box" })]);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first thought"]);
    expect(world.entry.box()).toBe("first thought");

    world.entry.setBox("");
    world.entry.setActivity("idle");
    await world.tick();
    expect(caller.receiptsOf("m1")).toEqual([
      "accepted",
      "entering",
      "entered",
      "returned",
      "handled-at-desk",
    ]);
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "held", "entering", "entered"]);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first thought", "second thought"]);
  });
});

describe("clearing a returned message", () => {
  test("two returns leave the user's draft untouched and each ends when the user replaces the box", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "one"), caller);
    await world.send(message("m2", "two"), caller);
    world.entry.setBox("my own draft");

    world.entry.moveQueuedBack();
    await world.tick();

    expect(caller.receiptsOf("m1")).toContain("returned");
    expect(caller.receiptsOf("m2")).toContain("returned");
    expect(world.entry.box()).toBe("one\ntwo\nmy own draft");
    world.entry.setBox("a different thought");
    await world.tick();

    expect(caller.receiptsOf("m1").at(-1)).toBe("handled-at-desk");
    expect(caller.receiptsOf("m2").at(-1)).toBe("handled-at-desk");
    expect(world.entry.box()).toBe("a different thought");
  });

  test("cancel of a returned message ends it cancelled and leaves its words in the box, never erasing them", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "back"), caller);
    world.entry.moveQueuedBack();
    await world.tick();

    await world.send({ kind: "cancel", id: "m1" }, caller);

    expect(caller.actionAnswer("cancel")).toEqual({ cancel: "m1", receipt: "done" });
    expect(caller.heard.find((answer) => "id" in answer && answer.receipt === "cancelled")).toMatchObject({
      id: "m1",
      left: "box",
      detail: expect.stringContaining("still in the box"),
    });
    expect(world.entry.box()).toBe("back");
  });
});

describe("what is watched, and for how long", () => {
  test("a message entered while the seat was idle is watched too: Up or an early Escape can bring it back", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "quick one"), caller);

    world.entry.setBox("quick one");
    await world.tick();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "returned"]);
  });

  test("settling removes the pending watch; returning the same text later cannot reopen it", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "old"), caller);
    const during = world.listener();
    await world.send({ kind: "pending" }, during);
    expect(during.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
    expect(during.heard.at(-1)).toEqual({ pending: true, receipt: "done", count: 1 });
    world.entry.finishTurn();
    await world.tick();

    world.entry.setBox("old");
    await world.tick();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
    const later = world.listener();
    await world.send({ kind: "status", id: "m1" }, later);
    expect(later.heard).toEqual(caller.heard);
    expect(during.receiptsOf("m1")).toEqual(caller.receiptsOf("m1"));
    const after = world.listener();
    await world.send({ kind: "pending" }, after);

    expect(after.heard).toEqual([{ pending: true, receipt: "done", count: 0 }]);
  });
});

describe("a dialog that opens on Enter", () => {
  test("holds the message question-open, and a later message waits behind it, until the dialog closes", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.openDialogOnNextEnter();

    await world.send(message("m1", "after a long idle"), caller);
    await world.send(message("m2", "next"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);
    expect(
      caller.heard.find((answer) => "id" in answer && answer.id === "m2" && answer.receipt === "held"),
    ).toMatchObject({
      reason: "question-open",
    });
    expect(world.entry.entered()).toEqual([]);
    world.entry.showQuestion(false);
    world.entry.setActivity("working");
    await world.tick();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered"]);
    // The watch resolves the dialog first; the next delivery pass can then take the follower.
    await world.tick();
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "held", "entering", "entered"]);
  });

  test("is judged once the dialog closes: back in the box is returned, and gone is handled-at-desk", async () => {
    const back = queueWorld();
    const backCaller = back.listener();
    back.entry.openDialogOnNextEnter();
    await back.send(message("m1", "hello"), backCaller);
    back.entry.showQuestion(false);
    back.entry.setBox("hello");
    await back.tick();
    expect(backCaller.receiptsOf("m1").at(-1)).toBe("returned");

    const gone = queueWorld();
    const goneCaller = gone.listener();
    gone.entry.openDialogOnNextEnter();
    await gone.send(message("m1", "hello"), goneCaller);
    gone.entry.showQuestion(false);
    await gone.tick();
    expect(goneCaller.receiptsOf("m1").at(-1)).toBe("handled-at-desk");
  });
});
