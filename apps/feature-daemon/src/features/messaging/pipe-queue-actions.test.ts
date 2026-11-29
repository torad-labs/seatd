import { expect, test } from "bun:test";
import { pipeQueueWorld, queuedWorld } from "./_pipe-queue-world.ts";
import { message, TICK_MS } from "./_turn-queue-world.ts";
import { MEMORY_SETTLE_MS } from "./pipe-session.memory.ts";

/*
 * Cancel, Send now and Stop on a pipe seat (34-seat-inbox.md section 14), as Claude Desktop does them for a message
 * already in Claude Code's queue: a cancel is Claude Code's cancel_async_message for the message's uuid, Send now is
 * that cancel and then the same words again at priority now under a new uuid, and Stop is an interrupt. seatd never
 * reads the program's answer, so the transcript decides: a message it never shows taken within the settle time was
 * taken back, and one it shows taken is entered, never sent twice.
 */

const SETTLE_TICKS: number = MEMORY_SETTLE_MS / TICK_MS + 1;

test("cancel of a queued message writes the session's cancel for its uuid and, once it never ran, answers cancelled", async () => {
  const { world, caller } = await queuedWorld();
  const canceller = world.listener();

  await world.send({ kind: "cancel", id: "m1" }, canceller);
  expect(world.session.written().at(-1)).toEqual({ kind: "cancel", uuid: "uuid-1" });
  expect(canceller.heard).toEqual([]);
  await world.tick(SETTLE_TICKS);

  expect(canceller.heard).toEqual([{ cancel: "m1", receipt: "done" }]);
  expect(caller.heard.at(-1)).toEqual({ id: "m1", receipt: "cancelled", left: "dropped" });
  world.session.endTurn();
  await world.tick();
  expect(world.session.ran()).toEqual([]);
});

test("cancel that crosses the turn taking the message in is refused already-entered, and the message is entered", async () => {
  const { world, caller } = await queuedWorld();
  world.session.toolStep();
  const canceller = world.listener();

  await world.send({ kind: "cancel", id: "m1" }, canceller);
  await world.tick();

  expect(canceller.heard).toEqual([{ cancel: "m1", receipt: "refused", reason: "already-entered" }]);
  expect(caller.receiptsOf("m1").slice(-2)).toEqual(["entered", "settled"]);
});

test("cancel of a message not yet written takes it back at once, and nothing reaches the session", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.setReady(false);
  await world.send(message("m1", "never"), caller);

  await world.send({ kind: "cancel", id: "m1" }, caller);
  world.setReady(true);
  await world.tick();

  expect(caller.heard).toContainEqual({ cancel: "m1", receipt: "done" });
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "cancelled"]);
  expect(caller.heard).toContainEqual({ id: "m1", receipt: "cancelled", left: "none" });
  expect(world.session.written()).toEqual([]);
});

test("cancel of an entered message is refused already-entered, of a cancelled one already-final, of an unknown id unknown-id", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  await world.send(message("m1", "ran"), caller);
  await world.tick();
  world.setReady(false);
  await world.send(message("m2", "taken back"), caller);
  await world.send({ kind: "cancel", id: "m2" }, caller);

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

test("now of a queued message takes it back, then sends it ahead at priority now under a new uuid, and it runs once", async () => {
  const { world, caller } = await queuedWorld();
  const asker = world.listener();

  await world.send({ kind: "now", id: "m1" }, asker);
  await world.tick(SETTLE_TICKS);

  expect(asker.heard).toEqual([{ now: "m1", receipt: "done" }]);
  expect(world.session.written()).toEqual([
    { kind: "message", text: "Ship it after the docs", uuid: "uuid-1", isNow: false },
    { kind: "cancel", uuid: "uuid-1" },
    { kind: "message", text: "Ship it after the docs", uuid: "uuid-2", isNow: true },
  ]);
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
  world.session.endTurn();
  await world.tick();
  expect(world.session.ran()).toEqual(["Ship it after the docs"]);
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

test("now of a message not yet written sends it at priority now", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.setReady(false);
  await world.send(message("m1", "first thing"), caller);
  await world.send({ kind: "now", id: "m1" }, caller);
  world.setReady(true);
  await world.tick();

  expect(caller.heard).toContainEqual({ now: "m1", receipt: "done" });
  expect(world.session.written()).toEqual([
    { kind: "message", text: "first thing", uuid: "uuid-1", isNow: true },
  ]);
});

test("now while a cancel of the same message is being judged is refused cancel-in-progress", async () => {
  const { world } = await queuedWorld();
  // No dequeue shown, so the cancel is judged only at the settle time.
  world.session.setShowsDequeue(false);
  const asker = world.listener();
  await world.send({ kind: "cancel", id: "m1" }, asker);

  await world.send({ kind: "now", id: "m1" }, asker);

  expect(asker.heard).toEqual([{ now: "m1", receipt: "refused", reason: "cancel-in-progress" }]);
});

test("stop writes the session's interrupt and answers done", async () => {
  const world = pipeQueueWorld();
  const asker = world.listener();
  world.session.startTurn();

  await world.send({ kind: "stop" }, asker);

  expect(asker.heard).toEqual([{ stop: true, receipt: "done" }]);
  expect(world.session.written()).toEqual([{ kind: "interrupt" }]);
  expect(world.session.isWorking()).toBe(false);
});

test("stop on a program whose profile names no line is refused no-interrupt", async () => {
  const world = pipeQueueWorld();
  const asker = world.listener();
  world.session.setHasLines(false);

  await world.send({ kind: "stop" }, asker);

  expect(asker.heard).toEqual([{ stop: true, receipt: "refused", reason: "no-interrupt" }]);
});
