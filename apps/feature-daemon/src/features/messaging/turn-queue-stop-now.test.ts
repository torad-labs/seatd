import { describe, expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import { message, queueWorld } from "./_turn-queue-world.ts";
import type { TurnLook } from "./turn-entry.port.ts";

describe("stop", () => {
  test("on a working seat presses one interrupt and answers done", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");

    await world.send({ kind: "stop" }, caller);

    expect(caller.heard).toEqual([{ stop: true, receipt: "done" }]);
    expect(world.entry.interrupts()).toBe(1);
  });

  test("on an idle seat is refused not-working, and on a seat with a question open question-open, pressing nothing", async () => {
    const world = queueWorld();
    const idle = world.listener();
    await world.send({ kind: "stop" }, idle);

    const asking = world.listener();
    world.entry.setActivity("working");
    world.entry.showQuestion(true);
    await world.send({ kind: "stop" }, asking);

    expect(idle.heard).toEqual([{ stop: true, receipt: "refused", reason: "not-working" }]);
    expect(asking.heard).toEqual([{ stop: true, receipt: "refused", reason: "question-open" }]);
    expect(world.entry.interrupts()).toBe(0);
  });

  test("leaves a held message as it is", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setBox("a draft");
    await world.send(message("m1", "waiting"), caller);
    world.entry.setActivity("working");

    await world.send({ kind: "stop" }, caller);

    expect(caller.receiptsOf("m1")).toEqual(["accepted", "held"]);
    expect(world.entry.box()).toBe("a draft");
  });
});

describe("now", () => {
  test("on the second of two waiting messages stops the running turn once and enters it before the first", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.setReady(false);
    await world.send(message("m1", "first"), caller);
    await world.send(message("m2", "second"), caller);
    world.entry.setActivity("working");

    await world.send({ kind: "now", id: "m2" }, caller);
    world.setReady(true);
    await world.tick();

    expect(caller.actionAnswer("now")).toEqual({ now: "m2", receipt: "done" });
    expect(world.entry.interrupts()).toBe(1);
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["second", "first"]);
  });

  test("an interruptFor() rejection rolls the message back to waiting instead of wedging it in entering", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.setReady(false);
    await world.send(message("m1", "urgent"), caller);
    await world.send({ kind: "now", id: "m1" }, caller);

    const originalLook = world.entry.look;
    let shouldFail = true;
    world.entry.look = async (seat: SeatName): Promise<TurnLook> => {
      if (shouldFail) {
        shouldFail = false;
        throw new Error("screen unavailable");
      }
      return await originalLook(seat);
    };

    world.setReady(true);
    await world.tick();
    expect(world.entry.entered()).toEqual([]);

    // Next tick retries cleanly because status rolled back to waiting instead of staying wedged in entering.
    await world.tick();
    expect(world.entry.entered().map((entered) => entered.text)).toEqual(["urgent"]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered"]);
  });
});

describe("now refused", () => {
  test("on a message held question-open answers its hold, and arms nothing for when the question closes", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    world.entry.showQuestion(true);
    await world.send(message("m1", "urgent"), caller);

    await world.send({ kind: "now", id: "m1" }, caller);
    world.entry.showQuestion(false);
    await world.tick();

    expect(caller.actionAnswer("now")).toEqual({ now: "m1", receipt: "refused", reason: "question-open" });
    expect(world.entry.interrupts()).toBe(0);
  });

  test("on a message held by a draft answers draft-in-box, and no Escape follows once the box is clear", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setBox("a draft");
    world.entry.setActivity("working");
    await world.send(message("m1", "urgent"), caller);

    await world.send({ kind: "now", id: "m1" }, caller);
    world.entry.setBox("");
    await world.tick();

    expect(caller.actionAnswer("now")).toEqual({ now: "m1", receipt: "refused", reason: "draft-in-box" });
    expect(world.entry.interrupts()).toBe(0);
  });

  test("on an entered message or an unknown one", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "done"), caller);

    await world.send({ kind: "now", id: "m1" }, caller);
    await world.send({ kind: "now", id: "m9" }, caller);

    expect(caller.heard.filter((answer) => "now" in answer)).toEqual([
      expect.objectContaining({ now: "m1", receipt: "refused", reason: "already-entered" }),
      expect.objectContaining({ now: "m9", receipt: "refused", reason: "unknown-id" }),
    ]);
  });
});
