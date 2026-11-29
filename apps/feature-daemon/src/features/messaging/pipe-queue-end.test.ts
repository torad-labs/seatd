import { expect, test } from "bun:test";
import { queuedWorld } from "./_pipe-queue-world.ts";

/*
 * A pipe seat's queue ending while a cancel or a Send now is still being judged (34-seat-inbox.md sections 4 and 14):
 * the action is refused with the end's own reason before the end returns, so the socket that ends its connections
 * right after has written it, and the quick look the judgment had set is cleared.
 */

test("daemon detach drops a pending cancel without writing and clears its timer", async () => {
  const { world, caller } = await queuedWorld();
  const canceller = world.listener();
  await world.send({ kind: "cancel", id: "m1" }, canceller);
  expect(canceller.heard).toEqual([]);
  expect(world.clock.pendingTimers).toBeGreaterThan(0);

  const before = world.inbox.find(world.seat, "m1");
  const receipts = caller.heard.slice();
  world.queue.detach();
  await world.settle();

  expect(world.inbox.find(world.seat, "m1")).toEqual(before);
  expect(caller.heard).toEqual(receipts);
  expect(canceller.heard).toEqual([]);
  expect(world.clock.pendingTimers).toBe(0);
});

test("a Send now still judged when the seat loses its input box is refused no-input-box, once", async () => {
  const { world } = await queuedWorld();
  const asker = world.listener();
  await world.send({ kind: "now", id: "m1" }, asker);
  expect(asker.heard).toEqual([]);

  world.queue.seatEnded("no-input-box");
  await world.settle();

  expect(asker.heard).toEqual([{ now: "m1", receipt: "refused", reason: "no-input-box" }]);
  expect(world.clock.pendingTimers).toBe(0);
});
