import { expect, test } from "bun:test";
import { createInFlightTracker } from "./in-flight.service.ts";

test("all drains wait for the last distinct call; duplicate leaves do not alter totals or release a sibling", async () => {
  const tracker = createInFlightTracker();
  const pending = Symbol("pending");
  expect(await Promise.race([tracker.settled(), pending])).toBeUndefined();

  const first = tracker.enter("status");
  const second = tracker.enter("status");
  const finishWait = tracker.enter("waitFor");
  const drain = tracker.settled();
  first();
  first();
  const entered = { status: 2, waitFor: 1 };
  expect(tracker.verbs()).toEqual({ running: { status: 1, waitFor: 1 }, entered });
  finishWait();
  expect(tracker.verbs()).toEqual({ running: { status: 1 }, entered });
  const later = tracker.settled();
  expect(await Promise.race([drain, pending])).toBe(pending);
  expect(await Promise.race([later, pending])).toBe(pending);

  second();
  expect(await Promise.race([drain, pending])).toBeUndefined();
  expect(await Promise.race([later, pending])).toBeUndefined();
  expect(tracker.verbs()).toEqual({ running: {}, entered });
});
