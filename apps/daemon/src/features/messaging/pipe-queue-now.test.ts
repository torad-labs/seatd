import { expect, test } from "bun:test";
import { pipeQueueWorld, queuedWorld } from "./_pipe-queue-world.ts";
import { message } from "./_turn-queue-world.ts";
import { NOW_REPLY_MS } from "./pending-actions.service.ts";
import { CANCEL_LOOK_MS } from "./pipe-queue.service.ts";
import { MEMORY_SETTLE_MS } from "./pipe-session-launcher.memory.ts";

/*
 * Send now as fast as Desktop's own (November 21, 2026: a tap waited seven seconds, two of them for the
 * settle time after Claude Code had taken the message back, five for Claude Code to stop a running Bash). The
 * session's dequeue, written as it acts on the cancel, ends the wait; the settle time is only the ceiling. Then each
 * tool the running turn still runs is moved to the background, as Desktop's detachToolsForSendNow does.
 */

test("immediate dequeue and explicit cancel-removal give the same priority change, never a second delivery", async () => {
  for (const showRemoval of [false, true]) {
    const { world, caller } = await queuedWorld();
    world.session.setShowsCancelRemoval(showRemoval);
    const asker = world.listener();
    const tapped = world.clock.now();
    await world.send({ kind: "now", id: "m1" }, asker);
    world.clock.advance(CANCEL_LOOK_MS);
    await world.settle();
    expect(world.clock.now() - tapped).toBeLessThan(MEMORY_SETTLE_MS);
    expect(asker.heard).toEqual([{ now: "m1", receipt: "done" }]);
    expect(world.session.written()).toEqual([
      { kind: "message", text: "Ship it after the docs", uuid: "uuid-1", isNow: false },
      { kind: "cancel", uuid: "uuid-1" },
      { kind: "message", text: "Ship it after the docs", uuid: "uuid-2", isNow: true },
    ]);
    expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
    expect(world.session.ran()).toEqual(["Ship it after the docs"]);
    world.session.endTurn();
    await world.tick();
    expect(world.session.ran()).toEqual(["Ship it after the docs"]);
  }
});

test("cancel drops the queued turn with or without the extra cleared_on_cancel record", async () => {
  for (const showRemoval of [false, true]) {
    const { world, caller } = await queuedWorld();
    world.session.setShowsCancelRemoval(showRemoval);
    const canceller = world.listener();
    await world.send({ kind: "cancel", id: "m1" }, canceller);
    expect(world.session.written().at(-1)).toEqual({ kind: "cancel", uuid: "uuid-1" });
    expect(canceller.heard).toEqual([]);
    world.clock.advance(CANCEL_LOOK_MS);
    await world.settle();
    expect(canceller.heard).toEqual([{ cancel: "m1", receipt: "done" }]);
    expect(caller.heard.at(-1)).toEqual({ id: "m1", receipt: "cancelled", left: "dropped" });
    world.session.endTurn();
    await world.tick();
    expect(world.session.ran()).toEqual([]);
  }
});

test("now re-sends when cleared_on_cancel is read before the launcher says it wrote the cancel", async () => {
  const { world, caller } = await queuedWorld();
  world.session.setShowsCancelRemoval(true);
  const release = world.session.holdNextCancelAnswer();
  const asker = world.listener();

  await world.send({ kind: "now", id: "m1" }, asker);
  // Claude Code has written its removal; the pending transcript observation reads it while the launcher's answer is still out.
  await world.tick();
  expect(caller.heard.some((heard) => "receipt" in heard && heard.receipt === "cancelled")).toBe(false);
  release();
  await world.settle();
  world.clock.advance(CANCEL_LOOK_MS);
  await world.settle();

  expect(asker.heard).toEqual([{ now: "m1", receipt: "done" }]);
  expect(world.session.written().at(-1)).toEqual({
    kind: "message",
    text: "Ship it after the docs",
    uuid: "uuid-2",
    isNow: true,
  });
  expect(world.session.ran()).toEqual(["Ship it after the docs"]);
});

test("a Stop at the desk read while a cancel the launcher never took was out ends the message dropped", async () => {
  const { world, caller } = await queuedWorld();
  world.session.setLauncher("notTaken");
  const release = world.session.holdNextCancelAnswer();
  const asker = world.listener();

  await world.send({ kind: "now", id: "m1" }, asker);
  world.session.clearQueue();
  await world.tick();
  release();
  await world.settle();

  expect(asker.heard).toEqual([{ now: "m1", receipt: "refused", reason: "already-final" }]);
  expect(caller.heard.at(-1)).toMatchObject({ id: "m1", receipt: "cancelled", left: "dropped" });
  expect(world.session.ran()).toEqual([]);
});

test("when a program says nothing on cancel or nothing at all, now never writes a second copy and never refuses", async () => {
  const { world, caller } = await queuedWorld();
  world.session.setIgnoresCancel(true);
  world.session.runTool("toolu-build");
  const asker = world.listener();

  await world.send({ kind: "now", id: "m1" }, asker);
  world.clock.advance(MEMORY_SETTLE_MS - CANCEL_LOOK_MS);
  await world.settle();
  expect(asker.heard).toEqual([]);
  expect(world.session.written().filter((line) => line.kind === "message")).toHaveLength(1);

  world.clock.advance(CANCEL_LOOK_MS);
  await world.settle();
  expect(asker.heard).toEqual([{ now: "m1", receipt: "done" }]);
  expect(world.session.written()).toEqual([
    { kind: "message", text: "Ship it after the docs", uuid: "uuid-1", isNow: false },
    { kind: "cancel", uuid: "uuid-1" },
    { kind: "detach", toolUse: "toolu-build" },
    { kind: "interrupt" },
  ]);
  expect(caller.receiptsOf("m1")).toEqual(["accepted", "entering", "held", "entered", "settled"]);
  expect(world.session.ran()).toEqual(["Ship it after the docs"]);
  world.session.endTurn();
  await world.tick();
  expect(world.session.ran()).toEqual(["Ship it after the docs"]);

  const cases = [
    {
      hasControlLines: true,
      expectedWritten: [
        { kind: "message", text: "Ship it after the docs", uuid: "uuid-1", isNow: false },
        { kind: "cancel", uuid: "uuid-1" },
        { kind: "interrupt" },
      ],
    },
    {
      hasControlLines: false,
      expectedWritten: [{ kind: "message", text: "Ship it after the docs", uuid: "uuid-1", isNow: false }],
    },
  ] as const;
  for (const { hasControlLines, expectedWritten } of cases) {
    const silentWorld = pipeQueueWorld();
    silentWorld.session.setSilent(true);
    await silentWorld.send(message("m1", "Ship it after the docs"), silentWorld.listener());
    await silentWorld.tick();
    silentWorld.session.setHasLines(hasControlLines);
    const silentAsker = silentWorld.listener();
    await silentWorld.send({ kind: "now", id: "m1" }, silentAsker);
    silentWorld.clock.advance(MEMORY_SETTLE_MS);
    await silentWorld.settle();
    expect(silentAsker.heard).toEqual([]);
    silentWorld.clock.advance(NOW_REPLY_MS);
    await silentWorld.settle();
    expect(silentAsker.heard).toEqual([{ now: "m1", receipt: "queued" }]);
    expect(silentWorld.session.written()).toEqual(expectedWritten);
  }
});

test("a message the transcript already shows taken satisfies Send now, and no cancel is written", async () => {
  const { world, caller } = await queuedWorld();
  // The turn ended and the next one began on the message: a dequeue and its user record, before any cancel.
  world.session.endTurn();
  const asker = world.listener();

  await world.send({ kind: "now", id: "m1" }, asker);
  world.clock.advance(MEMORY_SETTLE_MS);
  await world.settle();

  expect(asker.heard).toEqual([{ now: "m1", receipt: "done" }]);
  expect(world.session.written().map((line) => line.kind)).toEqual(["message"]);
  expect(caller.receiptsOf("m1").slice(-2)).toEqual(["entered", "settled"]);
  expect(world.session.ran()).toEqual(["Ship it after the docs"]);
});

test("now of a message not yet written moves the running tools too", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.startTurn();
  world.session.runTool("toolu-build");
  world.setReady(false);
  await world.send(message("m1", "first thing"), caller);
  await world.send({ kind: "now", id: "m1" }, caller);
  world.setReady(true);
  await world.tick();

  expect(caller.heard).toContainEqual({ now: "m1", receipt: "done" });
  expect(world.session.written()).toEqual([
    { kind: "message", text: "first thing", uuid: "uuid-1", isNow: true },
    { kind: "detach", toolUse: "toolu-build" },
  ]);
});

test("now detaches only still-running tools after its line, leaving a later message queued to run once", async () => {
  const { world, caller } = await queuedWorld();
  world.session.runTool("toolu-build");
  world.session.runTool("toolu-read");
  world.session.runTool("toolu-agent");
  world.session.endTool("toolu-read");
  await world.send(message("m2", "and the tests"), caller);
  await world.tick();
  const asker = world.listener();

  await world.send({ kind: "now", id: "m1" }, asker);
  world.clock.advance(CANCEL_LOOK_MS);
  await world.settle();
  expect(asker.heard).toEqual([{ now: "m1", receipt: "done" }]);
  expect(world.session.waiting()).toEqual(["and the tests"]);
  expect(world.session.written().slice(2)).toEqual([
    { kind: "cancel", uuid: "uuid-1" },
    { kind: "message", text: "Ship it after the docs", uuid: "uuid-3", isNow: true },
    { kind: "detach", toolUse: "toolu-build" },
    { kind: "detach", toolUse: "toolu-agent" },
  ]);
  expect(world.session.running(world.seat, { target: undefined })).toEqual([]);
  world.session.endTurn();
  await world.tick();

  expect(world.session.ran()).toEqual(["Ship it after the docs", "and the tests"]);
  expect(caller.receiptsOf("m2").slice(-2)).toEqual(["entered", "settled"]);
});
