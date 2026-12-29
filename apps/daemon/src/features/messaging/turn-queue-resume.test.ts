import { describe, expect, test } from "bun:test";
import { message, queueWorld } from "./_turn-queue-world.ts";

/*
 * The pieces an interrupted entry left in the box are the queue's to keep, not the adapter's:
 * a `held` answer says how many, and the message's next entry carries the
 * number back as `resumeAt`.
 */

describe("a message whose entry a dialog interrupted", () => {
  test("resumes its held pieces exactly once without passing its offset to the next message", async () => {
    const world = queueWorld();
    const caller = world.listener();
    const release = world.entry.holdNextEntry();
    world.queue.receive(message("m1", "a long message"), caller);
    release({ kind: "held", reason: "question-open", typedPieces: 2 });
    await world.settle();

    world.setReady(false);
    await world.send(message("m2", "the next one"), caller);
    await world.send({ kind: "now", id: "m2" }, caller);
    expect(caller.actionAnswer("now")).toBeUndefined();
    world.setReady(true);
    world.entry.setActivity("working");
    world.queue.ready();
    world.clock.advance(0);
    await world.settle();
    expect(caller.actionAnswer("now")).toEqual({ now: "m2", receipt: "done" });
    expect(world.entry.interrupts()).toBe(0);
    expect(world.entry.entered().map(({ text }) => text)).toEqual(["a long message", "the next one"]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered"]);

    expect(world.entry.resumes()).toEqual([0, 2, 0]);
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "held", "entering", "entered"]);
  });

  test("starts from nothing again once a later hold says nothing of it is in the box", async () => {
    const world = queueWorld();
    const caller = world.listener();
    const release = world.entry.holdNextEntry();
    world.queue.receive(message("m1", "a long message"), caller);
    release({ kind: "held", reason: "question-open", typedPieces: 2 });
    await world.settle();
    world.entry.setBox("words of his own");
    await world.tick();
    world.entry.setBox("");

    await world.tick();

    expect(world.entry.resumes()).toEqual([0, 2, 0]);
    expect(caller.receiptsOf("m1").at(-1)).toBe("entered");
  });
});
