import { describe, expect, test } from "bun:test";
import { pipeQueueWorld, queuedWorld } from "./_pipe-queue-world.ts";
import { message, TICK_MS } from "./_turn-queue-world.ts";
import { MEMORY_SETTLE_MS } from "./pipe-session-launcher.memory.ts";

/*
 * Cancel, Send now and Stop on a pipe seat (34-seat-inbox.md section 14), as Claude Desktop does them for a message
 * already in Claude Code's queue: a cancel is Claude Code's cancel_async_message for the message's uuid, Send now is
 * that cancel and then the same words again at priority now under a new uuid, and Stop is an interrupt. seatd never
 * reads the program's answer, so the transcript decides: a message it never shows taken within the settle time was
 * taken back, and one it shows taken is entered, never sent twice.
 */

const SETTLE_TICKS: number = MEMORY_SETTLE_MS / TICK_MS + 1;

test("cancel that crosses the turn taking the message in is refused already-entered, and the message is entered", async () => {
  const { world, caller } = await queuedWorld();
  world.session.toolStep();
  const canceller = world.listener();

  await world.send({ kind: "cancel", id: "m1" }, canceller);
  await world.tick();

  expect(canceller.heard).toEqual([{ cancel: "m1", receipt: "refused", reason: "already-entered" }]);
  expect(caller.receiptsOf("m1").slice(-2)).toEqual(["entered", "settled"]);
});

test("cancel of an entered message is refused already-entered, of a cancelled one already-final, of an unknown id unknown-id", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  await world.send(message("m1", "ran"), caller);
  await world.tick();
  world.setReady(false);
  await world.send(message("m2", "taken back"), caller);
  await world.send({ kind: "cancel", id: "m2" }, caller);
  expect(caller.heard).toContainEqual({ cancel: "m2", receipt: "done" });
  expect(caller.receiptsOf("m2")).toEqual(["accepted", "cancelled"]);
  expect(caller.heard).toContainEqual({ id: "m2", receipt: "cancelled", left: "none" });
  world.setReady(true);
  await world.tick();
  expect(world.session.written()).toEqual([{ kind: "message", uuid: "uuid-1", text: "ran", isNow: false }]);

  const asker = world.listener();
  await world.send({ kind: "cancel", id: "m1" }, asker);
  await world.send({ kind: "cancel", id: "m2" }, asker);
  await world.send({ kind: "cancel", id: "m9" }, asker);

  expect(asker.heard).toEqual([
    { cancel: "m1", receipt: "refused", reason: "already-entered" },
    { cancel: "m2", receipt: "refused", reason: "already-final" },
    { cancel: "m9", receipt: "refused", reason: "unknown-id" },
  ]);
});

test("now that crosses the turn taking the message in is refused already-entered and sends nothing again", async () => {
  const { world } = await queuedWorld();
  world.session.toolStep();
  const asker = world.listener();

  await world.send({ kind: "now", id: "m1" }, asker);
  await world.tick(SETTLE_TICKS);

  expect(asker.heard).toEqual([{ now: "m1", receipt: "refused", reason: "already-entered" }]);
  expect(world.session.written().filter((line) => line.kind === "message")).toHaveLength(1);
  expect(world.session.ran()).toEqual(["Ship it after the docs"]);
});

describe("a second action while an earlier one of the same message is being judged", () => {
  test("a cancel hears what the first cancel came to, and a Send now that the message is final", async () => {
    const { world, caller } = await queuedWorld();
    // No dequeue shown, so the cancel is judged only at the settle time.
    world.session.setShowsDequeue(false);
    const asker = world.listener();
    for (const kind of ["cancel", "cancel", "now"] as const) {
      await world.send({ kind, id: "m1" }, asker);
    }
    expect(asker.heard).toEqual([]);

    await world.tick(SETTLE_TICKS);

    expect(asker.heard).toEqual([
      { cancel: "m1", receipt: "done" },
      { cancel: "m1", receipt: "done" },
      { now: "m1", receipt: "refused", reason: "already-final" },
    ]);
    expect(world.session.written().filter((line) => line.kind === "cancel")).toHaveLength(1);
    expect(caller.receiptsOf("m1").at(-1)).toBe("cancelled");
  });

  test("a cancel after a Send now wins: the message is taken back and never sent again", async () => {
    const { world, caller } = await queuedWorld();
    world.session.setShowsDequeue(false);
    const asker = world.listener();
    await world.send({ kind: "now", id: "m1" }, asker);
    await world.send({ kind: "cancel", id: "m1" }, asker);

    await world.tick(SETTLE_TICKS);

    expect(asker.heard).toContainEqual({ cancel: "m1", receipt: "done" });
    expect(asker.heard).toContainEqual({ now: "m1", receipt: "refused", reason: "already-final" });
    expect(caller.receiptsOf("m1").at(-1)).toBe("cancelled");
    world.session.endTurn();
    await world.tick();
    expect(world.session.ran()).toEqual([]);
  });
});

test("stop cannot interrupt without a profile line; enabling it interrupts the same turn", async () => {
  const world = pipeQueueWorld();
  const asker = world.listener();
  world.session.startTurn();

  world.session.setHasLines(false);
  await world.send({ kind: "stop" }, asker);
  expect(asker.heard).toEqual([{ stop: true, receipt: "refused", reason: "no-interrupt" }]);
  expect(world.session.written()).toEqual([]);
  expect(world.session.isWorking()).toBe(true);

  world.session.setHasLines(true);
  await world.send({ kind: "stop" }, asker);
  expect(asker.heard.at(-1)).toEqual({ stop: true, receipt: "done" });
  expect(world.session.written()).toEqual([{ kind: "interrupt" }]);
  expect(world.session.isWorking()).toBe(false);
});
