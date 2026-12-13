import { expect, test } from "bun:test";
import { createFleetFeed } from "./fleet-feed.service.ts";

test("watch catches a change before or during the wait, and expired cursors resync", async () => {
  const feed = createFleetFeed("boot", 2);
  const start = feed.since(undefined);
  const active = feed.wait(start.cursor, Promise.withResolvers<void>().promise);
  feed.note({ kind: "assigned", id: "worker", at: 1 });
  await active;
  feed.note({ kind: "reported", id: "worker", at: 2 });
  expect(feed.since(start.cursor)).toMatchObject({ isReset: false, events: [{ seq: 1 }, { seq: 2 }] });
  feed.note({ kind: "verified", id: "worker", at: 2 });
  expect(feed.since(start.cursor)).toMatchObject({ isReset: true, events: [] });
  expect(feed.since("other:3").isReset).toBe(true);
  const { cursor } = feed.since(undefined);
  await feed.wait(cursor, Promise.resolve());
  expect(feed.since(cursor)).toEqual({ cursor, isReset: false, events: [] });
});
