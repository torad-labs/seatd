import { describe, expect, test } from "bun:test";
import { message, queueWorld } from "./_turn-queue-world.ts";

/*
 * The pieces an interrupted entry left in the box are the queue's to keep, not the adapter's
 * (35-durable-turn-inbox.md section 4): a `held` answer says how many, and the message's next entry carries the
 * number back as `resumeAt`.
 */

describe("a message whose entry a dialog interrupted", () => {
  test("is entered next with the pieces its hold said the box holds, and is answered entering only once", async () => {
    const world = queueWorld();
    const caller = world.listener();
    const release = world.entry.holdNextEntry();
    world.queue.receive(message("m1", "a long message"), caller);
    release({ kind: "held", reason: "question-open", typedPieces: 2 });
    await world.settle();

    await world.tick();

    expect(world.entry.resumes()).toEqual([0, 2]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered"]);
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

  test("leaves the next message to start from its first piece", async () => {
    const world = queueWorld();
    const caller = world.listener();
    const release = world.entry.holdNextEntry();
    world.queue.receive(message("m1", "a long message"), caller);
    release({ kind: "held", reason: "question-open", typedPieces: 2 });
    await world.settle();
    await world.tick();

    await world.send(message("m2", "the next one"), caller);

    expect(world.entry.resumes()).toEqual([0, 2, 0]);
    expect(caller.receiptsOf("m2")).toEqual(["accepted", "entering", "entered"]);
  });
});
