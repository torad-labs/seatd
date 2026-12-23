import { expect, test } from "bun:test";
import { attachObserver, createHarness, seat, subscriberObserver } from "./_event-harness.ts";
import type { EventSubscription } from "./events.service.ts";

const OBSERVER_SLOTS = 8;
const ALL_STATES: number = 2 ** OBSERVER_SLOTS;

// A Gray code changes just the slot at the lowest set bit. The last step removes the final observer.
function changedSlot(step: number): number {
  let remaining = step;
  while (remaining % 2 === 0) {
    remaining /= 2;
  }
  return Math.min(Math.log2(step / remaining), OBSERVER_SLOTS - 1);
}

// A caller deciding whether a terminal is open counts screen viewers, never background event subscribers.
test("viewer and observer totals stay exact through every subset of active subscriptions", () => {
  const { events } = createHarness();
  const attached = new Set<number>();
  const subscriptions = new Map<number, EventSubscription>();
  // The reflected binary Gray code changes one slot at each step. The final step returns to none.
  for (let step = 1; step <= ALL_STATES; step += 1) {
    const index = changedSlot(step);
    const known = subscriptions.get(index);
    if (known === undefined) {
      const isViewer = index % 2 === 0;
      let observer = subscriberObserver();
      if (isViewer) {
        observer = attachObserver();
      }
      const added = events.subscribe(seat, { observer, replay: "none" });
      if (!added.ok) {
        throw new Error("The fixture subscription was refused.");
      }
      subscriptions.set(index, added.value);
      if (isViewer) {
        attached.add(index);
      }
    } else {
      known.unsubscribe();
      subscriptions.delete(index);
      attached.delete(index);
    }
    expect(events.viewerCount(seat)).toBe(attached.size);
    expect(events.observerCount(seat)).toBe(subscriptions.size);
  }
  expect(events.observerCount(seat)).toBe(0);
});
