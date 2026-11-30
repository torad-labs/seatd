import { expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import { pipeQueueWorld } from "./_pipe-queue-world.ts";
import { message, TICK_MS } from "./_turn-queue-world.ts";
import { MEMORY_SETTLE_MS } from "./pipe-session.memory.ts";
import type { PipeMessageLine, PipeWrite } from "./pipe-session.port.ts";

/*
 * A pipe seat's inbox (34-seat-inbox.md section 14): a message goes into the session at once as Desktop's own
 * message line under a uuid seatd gives it, Claude Code holds it while a turn runs, and the transcript says when it
 * was taken. Its answers are the turn inbox's, so the bridge's client reads them unchanged.
 */

/** Ticks enough for a cancel's settle time to pass. */
const SETTLE_TICKS: number = MEMORY_SETTLE_MS / TICK_MS + 1;

test("a message to an idle session starts a turn of its own: entering, entered while idle, settled", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();

  await world.send(message("m1", "Ship it"), caller);
  await world.tick();

  expect(caller.heard).toEqual([
    { id: "m1", receipt: "accepted", ahead: 0, from: "inbox", durable: true },
    { id: "m1", receipt: "entering" },
    { id: "m1", receipt: "entered", seatWasIdle: true },
    { id: "m1", receipt: "settled" },
  ]);
  expect(world.session.written()).toEqual([
    { kind: "message", text: "Ship it", uuid: "uuid-1", isNow: false },
  ]);
  expect(world.session.ran()).toEqual(["Ship it"]);
});

test("a message to an idle session whose transcript shows its enqueue a look before its turn is never held, and entered while idle", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  // Claude Code writes the enqueue, then the dequeue and the turn's user record a moment later: a look can fall between.
  world.session.delayNextStart();

  await world.send(message("m1", "Ship it"), caller);
  world.session.startDelayed();
  await world.tick();

  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
  expect(caller.heard).toContainEqual({ id: "m1", receipt: "entered", seatWasIdle: true });
});

test("a message mid-turn is held while the session queues it, and entered when the turn takes it in", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.startTurn();

  await world.send(message("m1", "and the docs"), caller);
  await world.tick();
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);
  expect(caller.heldOf("m1")).toEqual([expect.objectContaining({ reason: "queued-mid-turn" })]);

  world.session.toolStep();
  await world.tick();
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
  expect(caller.heard).toContainEqual({ id: "m1", receipt: "entered", seatWasIdle: false });
});

test("a message mid-turn is held the same when the session's transcript names the words it queued", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setShowsQueuedWords(true);
  world.session.startTurn();

  await world.send(message("m1", "and the docs"), caller);
  await world.tick();

  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);
  expect(caller.heldOf("m1")).toEqual([expect.objectContaining({ reason: "queued-mid-turn" })]);
});

test("a line no launcher confirmed is not called queued when another message enters the session's queue", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setLauncher("unconfirmedLost");
  world.session.startTurn();

  await world.send(message("m1", "maybe"), caller);
  // The desk's own message is queued behind the running turn: its enqueue names no message, and is not this one's.
  world.session.deskQueues();
  await world.tick(SETTLE_TICKS);

  expect(caller.receiptsOf("m1")).not.toContain("held");
  expect(caller.heard.at(-1)).toEqual(
    expect.objectContaining({ id: "m1", receipt: "uncertain", reason: "write-unconfirmed" }),
  );
});

test("a message held until the turn ends runs as the next turn, entered once", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.startTurn();
  await world.send(message("m1", "next"), caller);
  await world.tick();

  world.session.endTurn();
  await world.tick(2);

  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
  expect(world.session.ran()).toEqual(["next"]);
});

test("a message goes in only once the daemon serves", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.setReady(false);
  await world.send(message("m1", "later"), caller);
  await world.tick();
  expect(world.session.written()).toEqual([]);

  world.setReady(true);
  await world.tick();
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
});

test("a message that no launcher takes is refused entry-failed with nothing written", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setLauncher("notTaken");

  await world.send(message("m1", "lost"), caller);

  expect(caller.heard.at(-1)).toEqual({
    id: "m1",
    receipt: "refused",
    reason: "entry-failed",
    detail: "the seat's launcher has never asked for input, so it carries none",
  });
});

test("a message handed over but never shown in the transcript ends uncertain once the settle time passes", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setLauncher("unconfirmedLost");

  await world.send(message("m1", "maybe"), caller);
  await world.tick(SETTLE_TICKS);

  expect(caller.heard.at(-1)).toEqual(
    expect.objectContaining({ id: "m1", receipt: "uncertain", reason: "write-unconfirmed" }),
  );
});

test("a message dropped by the session unrun, as a Stop at the desk clears its queue, ends cancelled", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.startTurn();
  await world.send(message("m1", "dropped"), caller);
  await world.tick();

  world.session.clearQueue();
  await world.tick();

  expect(caller.heard.at(-1)).toEqual(
    expect.objectContaining({ id: "m1", receipt: "cancelled", left: "dropped" }),
  );
});

test("the same id and text replays a message; the same id with another text is refused id-conflict", async () => {
  const world = pipeQueueWorld();
  const first = world.listener();
  await world.send(message("m1", "once"), first);
  await world.tick();

  const again = world.listener();
  await world.send(message("m1", "once"), again);
  const other = world.listener();
  await world.send(message("m1", "something else"), other);

  expect(again.receiptsOf("m1")).toEqual(["accepted", "entering", "entered", "settled"]);
  expect(other.heard).toEqual([
    { id: "m1", receipt: "refused", reason: "id-conflict", detail: "that id was used for another text" },
  ]);
  expect(world.session.written()).toHaveLength(1);
});

test("the seat ending refuses a message never written and leaves one in the session uncertain", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.startTurn();
  await world.send(message("m1", "queued"), caller);
  world.setReady(false);
  await world.send(message("m2", "not yet"), caller);

  world.queue.seatEnded("seat-gone");
  await world.settle();

  expect(caller.heard).toContainEqual({ id: "m1", receipt: "uncertain", reason: "seat-gone" });
  expect(caller.heard).toContainEqual({ id: "m2", receipt: "refused", reason: "seat-gone" });
});

test("pending lists the seat's messages not yet over, with their first, entering and latest answers", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  await world.send(message("m0", "ran"), caller);
  await world.tick();
  world.session.startTurn();
  await world.send(message("m1", "waits"), caller);
  await world.tick();

  const later = world.listener();
  await world.send({ kind: "pending" }, later);

  expect(later.heard).toEqual([
    { id: "m1", receipt: "accepted", ahead: 0, from: "inbox", durable: true },
    { id: "m1", receipt: "entering" },
    expect.objectContaining({ id: "m1", receipt: "held", reason: "queued-mid-turn" }),
    { pending: true, receipt: "done", count: 1 },
  ]);
});

test("a rejection from session.send() settles the message as refused instead of wedging it in sending", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  const originalSend = world.session.send;
  let shouldReject = true;
  world.session.send = async (seat: SeatName, line: PipeMessageLine): Promise<PipeWrite> => {
    if (shouldReject) {
      shouldReject = false;
      throw new Error("pipe broken");
    }
    return await originalSend(seat, line);
  };

  await world.send(message("m1", "fails"), caller);
  await world.send(message("m2", "succeeds"), caller);
  await world.tick();

  expect(caller.heard).toContainEqual({
    id: "m1",
    receipt: "refused",
    reason: "entry-failed",
    detail: "pipe broken",
  });
  expect(caller.receiptsOf("m2")).toEqual(["accepted", "entering", "entered", "settled"]);
});
