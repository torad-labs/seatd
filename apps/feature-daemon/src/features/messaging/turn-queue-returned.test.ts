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
    await world.send(message("m2", "second thought"), caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "returned"]);
    expect(
      caller.heard.find((answer) => "id" in answer && answer.id === "m2" && answer.receipt === "held"),
    ).toMatchObject({
      reason: "returned-in-box",
    });
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["first thought"]);
    expect(world.entry.box()).toBe("first thought");
  });

  test("two returned together are each returned, and a draft after them is untouched", async () => {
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
  });
});

describe("a message the program moved back into the box (2)", () => {
  test("ends handled-at-desk once the box is cleared there, and the message behind it goes", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "back"), caller);
    world.entry.moveQueuedBack();
    await world.tick();
    await world.send(message("m2", "next"), caller);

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
  });

  test("a box that now holds something else plainly ends it handled-at-desk", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "back"), caller);
    world.entry.moveQueuedBack();
    await world.tick();

    world.entry.setBox("a different thought");
    await world.tick();

    expect(caller.receiptsOf("m1").at(-1)).toBe("handled-at-desk");
  });
});

describe("a message the program moved back into the box (3)", () => {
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
      detail: expect.stringContaining("still in the box"),
    });
    expect(world.entry.box()).toBe("back");
  });

  test("pending lists a returned message with returned as its latest answer", async () => {
    const world = queueWorld();
    const sender = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "back"), sender);
    world.entry.moveQueuedBack();
    await world.tick();
    const watcher = world.listener();

    await world.send({ kind: "pending" }, watcher);

    expect(watcher.receiptsOf("m1")).toEqual(["accepted", "entering", "returned"]);
    expect(watcher.heard.at(-1)).toEqual({ pending: true, receipt: "done", count: 1 });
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

  test("once the seat is seen idle with an empty box the watch ends: the same text reappearing is not a return", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "old"), caller);
    world.entry.finishTurn();
    await world.tick();

    world.entry.setBox("old");
    await world.tick();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
  });
});

describe("settled, and what pending lists of an entered message", () => {
  test("an entered message is settled when the seat is seen idle with an empty box, and a status afterwards replays it", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "ran"), caller);
    world.entry.finishTurn();

    await world.tick();
    const later = world.listener();
    await world.send({ kind: "status", id: "m1" }, later);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
    expect(later.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
  });

  test("pending lists an entered message only while its return watch is open, with its entering marker kept", async () => {
    const world = queueWorld();
    const sender = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "still watched"), sender);
    const during = world.listener();

    await world.send({ kind: "pending" }, during);

    expect(during.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
    expect(during.heard.at(-1)).toEqual({ pending: true, receipt: "done", count: 1 });

    world.entry.finishTurn();
    await world.tick();
    const after = world.listener();
    await world.send({ kind: "pending" }, after);

    expect(after.heard).toEqual([{ pending: true, receipt: "done", count: 0 }]);
  });
});

describe("settled, and what pending lists of an entered message (2)", () => {
  test("a returned message stays open: handled at the desk it ends handled-at-desk, never settled", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    await world.send(message("m1", "back"), caller);
    world.entry.moveQueuedBack();
    await world.tick();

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
  });

  test("is judged once the dialog closes: a turn started is entered", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.openDialogOnNextEnter();
    await world.send(message("m1", "hello"), caller);

    world.entry.showQuestion(false);
    world.entry.setActivity("working");
    await world.tick();

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered"]);
  });
});

describe("a dialog that opens on Enter (2)", () => {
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
