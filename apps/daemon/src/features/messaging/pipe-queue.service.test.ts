import { expect, test } from "bun:test";
import type { SeatName } from "#kernel/seat-name.ts";
import { pipeQueueWorld } from "./_pipe-queue-world.ts";
import { message, TICK_MS } from "./_turn-queue-world.ts";
import type { PipeMessageLine, PipeWrite } from "./pipe-session.port.ts";
import { MEMORY_SETTLE_MS } from "./pipe-session-launcher.memory.ts";

/*
 * A pipe seat's inbox (34-seat-inbox.md section 14): a message goes into the session at once as Desktop's own
 * message line under a uuid seatd gives it, Claude Code holds it while a turn runs, and the transcript says when it
 * was taken. Its answers are the turn inbox's, so the bridge's client reads them unchanged.
 */

/** Ticks enough for a cancel's settle time to pass. */
const SETTLE_TICKS: number = MEMORY_SETTLE_MS / TICK_MS + 1;

test("an idle delayed start enters once without a hold, and replays only to a matching resend", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  // A look can fall between enqueue and the turn's user record.
  world.session.delayNextStart();

  const request = message("m1", "Ship it");
  await world.send(request, caller);
  world.session.startDelayed();
  await world.tick();

  const again = world.listener();
  await world.send(request, again);
  const conflict = world.listener();
  await world.send(message("m1", "something else"), conflict);
  expect(conflict.heard).toEqual([
    { id: "m1", receipt: "refused", reason: "id-conflict", detail: "that id was used for another text" },
  ]);
  expect(again.heard).toEqual(caller.heard);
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

test("pending follows only the mid-turn message through the tool step that takes it", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  await world.send(message("m0", "ran"), caller);
  await world.tick();
  world.session.startTurn();

  await world.send(message("m1", "and the docs"), caller);
  await world.tick();
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);
  expect(caller.heldOf("m1")).toEqual([expect.objectContaining({ reason: "queued-mid-turn" })]);

  const later = world.listener();
  await world.send({ kind: "pending" }, later);

  expect(later.heard).toEqual([
    { id: "m1", receipt: "accepted", ahead: 0, from: "inbox", durable: true },
    { id: "m1", receipt: "entering" },
    expect.objectContaining({ id: "m1", receipt: "held", reason: "queued-mid-turn" }),
    { pending: true, receipt: "done", count: 1 },
  ]);

  world.session.toolStep();
  await world.tick();
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
  expect(caller.heard).toContainEqual({ id: "m1", receipt: "entered", seatWasIdle: false });
  expect(later.receiptsOf("m1")).toEqual(caller.receiptsOf("m1"));
});

test("a line no launcher confirmed is not called queued when another message enters the session's queue", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setLauncher("unconfirmedLost");
  world.session.startTurn();

  await world.send(message("m1", "maybe"), caller);
  expect(caller.receiptsOf("m1")).not.toContain("uncertain");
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
  world.session.setShowsQueuedWords(true);
  world.session.startTurn();
  await world.send(message("m1", "next"), caller);
  await world.tick();
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held"]);
  expect(caller.heldOf("m1")).toEqual([expect.objectContaining({ reason: "queued-mid-turn" })]);

  world.session.endTurn();
  await world.tick(2);

  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
  expect(world.session.ran()).toEqual(["next"]);
});

test("lines a launcher does not take wait in order, say why once, and go in once it takes them", async () => {
  for (const [mode, reason] of [
    ["notTaken", "launcher-not-asking"],
    ["handedBack", "launcher-busy"],
  ] as const) {
    const world = pipeQueueWorld();
    const caller = world.listener();
    world.session.setLauncher(mode);
    await world.send(message("m1", "first"), caller);
    await world.send(message("m2", "second"), caller);
    const waited = 100;
    await world.tick(waited);
    expect(caller.heldOf("m1"), mode).toEqual([expect.objectContaining({ reason })]);
    expect(caller.heldOf("m2"), mode).toEqual([expect.objectContaining({ reason })]);
    expect(world.session.written(), mode).toEqual([]);

    world.session.setLauncher("written");
    world.session.startTurn();
    world.queue.ready();
    world.queue.ready();
    await world.settle();
    expect(world.session.written(), mode).toHaveLength(2);
    world.session.endTurn();
    world.session.endTurn();
    await world.tick(2);
    expect(world.session.ran(), mode).toEqual(["first", "second"]);
    for (const id of ["m1", "m2"]) {
      expect(caller.receiptsOf(id).slice(-2), `${mode} ${id}`).toEqual(["entered", "settled"]);
    }
  }
});

test("a message that waited for its launcher and then opened a turn of its own found the seat idle", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setLauncher("handedBack");
  await world.send(message("m1", "after the clear"), caller);
  await world.tick();
  expect(caller.heldOf("m1")).toEqual([expect.objectContaining({ reason: "launcher-busy" })]);

  world.session.setLauncher("written");
  await world.tick(2);
  expect(caller.heard).toContainEqual({ id: "m1", receipt: "entered", seatWasIdle: true });
});

test("a line waiting for its launcher can be cancelled, sent now, or ended by its seat", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setLauncher("notTaken");
  await world.send(message("m1", "never mind"), caller);
  await world.send(message("m2", "later"), caller);
  await world.send(message("m3", "sooner"), caller);

  const actor = world.listener();
  await world.send({ kind: "cancel", id: "m1" }, actor);
  await world.send({ kind: "now", id: "m3" }, actor);
  expect(actor.heard).toEqual([
    { cancel: "m1", receipt: "done" },
    { now: "m3", receipt: "done" },
  ]);
  world.session.setLauncher("written");
  await world.tick();
  world.session.endTurn();
  await world.tick();
  expect(world.session.ran()).toEqual(["sooner", "later"]);

  world.session.setLauncher("notTaken");
  await world.send(message("m4", "too late"), caller);
  world.queue.seatEnded("seat-gone");
  expect(caller.heard.at(-1)).toMatchObject({ id: "m4", receipt: "refused", reason: "seat-gone" });
});

test("a program whose input closed for good refuses a line; a later one waits for daemon readiness", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setLauncher("inputClosed");
  await world.send(message("m1", "lost"), caller);

  expect(caller.heard.at(-1)).toEqual({
    id: "m1",
    receipt: "refused",
    reason: "entry-failed",
    detail: "the program's input closed before the line went in",
  });
  expect(world.session.written()).toEqual([]);

  world.session.setLauncher("written");
  world.setReady(false);
  await world.send(message("m2", "later"), caller);
  await world.tick();
  expect(world.session.written()).toEqual([]);
  world.setReady(true);
  await world.tick();
  expect(caller.receiptsOf("m2")).toEqual(["accepted", "entering", "entered", "settled"]);
  expect(world.session.ran()).toEqual(["later"]);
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
