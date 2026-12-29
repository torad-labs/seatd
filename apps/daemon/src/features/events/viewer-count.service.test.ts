import { expect, test } from "bun:test";
import { attachObserver, createHarness, seat, subscribed, subscriberObserver } from "./_event-harness.ts";

// A caller deciding whether a terminal is open counts screen viewers, never background event subscribers.
test("the viewer count follows the attached viewers and leaves a background subscriber out", () => {
  const harness = createHarness();
  const first = subscribed(harness, attachObserver());
  subscribed(harness, attachObserver());
  subscribed(harness, subscriberObserver());
  expect(harness.events.viewerCount(seat)).toBe(2);
  first.unsubscribe();
  expect(harness.events.viewerCount(seat)).toBe(1);
});
