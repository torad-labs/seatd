import { describe, expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import { message, queueWorld } from "./_turn-queue-world.ts";
import { NOW_REPLY_MS } from "./pending-actions.service.ts";
import type { TurnLook } from "./turn-entry.port.ts";

describe("stop", () => {
  test("stop is refused while idle or at a question; once working it preserves a held draft", async () => {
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
    world.entry.showQuestion(false);
    const caller = world.listener();
    world.entry.setBox("a draft");
    await world.send(message("m1", "waiting"), caller);
    world.entry.setActivity("working");

    const stopper = world.listener();
    await world.send({ kind: "stop" }, stopper);

    expect(stopper.heard).toEqual([{ stop: true, receipt: "done" }]);
    expect(world.entry.interrupts()).toBe(1);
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

describe("now while held or over", () => {
  test("priority survives a question and a draft without arming a later interrupt", async () => {
    const world = queueWorld();
    const caller = world.listener();
    world.entry.setActivity("working");
    world.entry.showQuestion(true);
    await world.send(message("m0", "normal"), caller);
    await world.send(message("m1", "urgent"), caller);

    await world.send({ kind: "now", id: "m1" }, caller);
    world.entry.showQuestion(false);
    world.entry.setBox("a draft");
    await world.tick();

    expect(caller.heard.some((answer) => "now" in answer)).toBe(false);
    world.clock.advance(NOW_REPLY_MS);
    await world.settle();
    expect(caller.actionAnswer("now")).toEqual({ now: "m1", receipt: "queued" });
    expect(world.entry.interrupts()).toBe(0);
    const second = world.listener();
    await world.send({ kind: "now", id: "m1" }, second);
    expect(world.entry.entered()).toEqual([]);
    world.entry.setBox("");
    world.queue.ready();
    world.clock.advance(0);
    await world.settle();

    expect(second.actionAnswer("now")).toEqual({ now: "m1", receipt: "done" });
    expect(world.entry.interrupts()).toBe(0);
    expect(world.entry.entered().map(({ text }) => text)).toEqual(["urgent", "normal"]);
  });

  test("on an entered message or an unknown one", async () => {
    const world = queueWorld();
    const caller = world.listener();
    await world.send(message("m1", "done"), caller);

    await world.send({ kind: "now", id: "m1" }, caller);
    await world.send({ kind: "now", id: "m9" }, caller);

    expect(caller.heard.filter((answer) => "now" in answer)).toEqual([
      expect.objectContaining({ now: "m1", receipt: "done" }),
      expect.objectContaining({ now: "m9", receipt: "refused", reason: "unknown-id" }),
    ]);
  });
});
