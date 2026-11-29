import { expect, test } from "bun:test";
import { message, queueWorld } from "./_turn-queue-world.ts";

/*
 * What a cancel left behind, as a structured field on every `cancelled` answer (34-seat-inbox.md section 3), so a
 * client never reads it from the detail's words: `none` when the words never reached the session, `box` when they
 * sit in its input box, `dropped` when the session took them into its queue and let them go unrun (a pipe seat's).
 */

/** The `cancelled` answer a listener heard for one message. */
function cancelledOf(heard: readonly unknown[], id: string): unknown {
  return heard.find(
    (answer) =>
      typeof answer === "object" &&
      answer !== null &&
      "id" in answer &&
      answer.id === id &&
      "receipt" in answer &&
      answer.receipt === "cancelled",
  );
}

test("a held message with nothing typed left nothing anywhere: left none", async () => {
  const world = queueWorld();
  const caller = world.listener();
  world.entry.setBox("a draft");
  await world.send(message("m1", "never mind"), caller);

  await world.send({ kind: "cancel", id: "m1" }, caller);

  expect(cancelledOf(caller.heard, "m1")).toEqual({ id: "m1", receipt: "cancelled", left: "none" });
});

test("a message a dialog interrupted mid-entry, its typed part erased, left none", async () => {
  const world = queueWorld();
  const caller = world.listener();
  const release = world.entry.holdNextEntry();
  world.queue.receive(message("m1", "half typed"), caller);
  world.entry.setBox("half typed");
  release({ kind: "held", reason: "question-open", typedPieces: 1 });
  await world.settle();

  await world.send({ kind: "cancel", id: "m1" }, caller);

  expect(cancelledOf(caller.heard, "m1")).toEqual({ id: "m1", receipt: "cancelled", left: "none" });
  expect(world.entry.box()).toBe("");
});

test("a message a dialog interrupted mid-entry whose typed part could not be erased left it in the box", async () => {
  const world = queueWorld();
  const caller = world.listener();
  const release = world.entry.holdNextEntry();
  world.queue.receive(message("m1", "half typed"), caller);
  world.entry.setBox("half typed and more");
  release({ kind: "held", reason: "question-open", typedPieces: 1 });
  await world.settle();

  await world.send({ kind: "cancel", id: "m1" }, caller);

  expect(cancelledOf(caller.heard, "m1")).toMatchObject({ receipt: "cancelled", left: "box" });
});

test("a message the program moved back into the box left it there: left box", async () => {
  const world = queueWorld();
  const caller = world.listener();
  world.entry.setActivity("working");
  await world.send(message("m1", "back"), caller);
  world.entry.moveQueuedBack();
  await world.tick();

  await world.send({ kind: "cancel", id: "m1" }, caller);

  expect(cancelledOf(caller.heard, "m1")).toMatchObject({ receipt: "cancelled", left: "box" });
});
