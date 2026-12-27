import { expect, test } from "bun:test";
import { pipeQueueWorld } from "./_pipe-queue-world.ts";
import { message } from "./_turn-queue-world.ts";

/*
 * The program a pipe inbox message belongs to: a message takes the current child's target when taken in, and waits
 * while a replacement has not yet named a fresh target. A later replacement never re-targets it to another child.
 */

const OLD_TARGET = { childId: "child-b", cancelScope: "scope-b" };
const NEW_TARGET = { childId: "child-c", cancelScope: "scope-c" };

test("a message keeps the target it took when admitted when delivery waits past another replacement", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setTarget(OLD_TARGET);
  world.setReady(false);
  await world.send(message("m1", "Ship it"), caller);
  await world.tick();
  expect(world.session.written()).toEqual([]);

  world.session.setTarget(NEW_TARGET);
  world.setReady(true);
  await world.tick();

  expect(world.session.written()).toEqual([
    { kind: "message", text: "Ship it", uuid: "uuid-1", isNow: false, target: OLD_TARGET },
  ]);
  expect(world.session.ran()).toEqual(["Ship it"]);
});

test("a message waits while a replacement awaits a fresh target and pins to that target once it asks", async () => {
  const world = pipeQueueWorld();
  const caller = world.listener();
  world.session.setTargetPending(true);
  await world.send(message("m1", "Ship it"), caller);
  await world.tick();
  expect(world.session.written()).toEqual([]);
  expect(caller.receiptsOf("m1")).toEqual(["accepted"]);

  world.session.setTarget(NEW_TARGET);
  world.session.setTargetPending(false);
  await world.tick();

  expect(world.session.written()).toEqual([
    { kind: "message", text: "Ship it", uuid: "uuid-1", isNow: false, target: NEW_TARGET },
  ]);
  expect(world.session.ran()).toEqual(["Ship it"]);
});
