import { expect, test } from "bun:test";
import { attachObserver, createHarness, seat, subscriberObserver } from "./_event-harness.ts";
import type { EventSubscription } from "./events.service.ts";

const NEAR_PERIOD_SEED = 7;
const CROSS_PERIOD_SEED = 19;
const SEQUENCE_SEEDS: readonly number[] = [1, NEAR_PERIOD_SEED, CROSS_PERIOD_SEED];
const SEQUENCE_STEPS = 40;
const OBSERVER_SLOTS = 8;
const PHASE_STEPS = 3;

// A caller deciding whether a terminal is open counts screen viewers, never background event subscribers.
test.each(SEQUENCE_SEEDS)("viewer counts follow generated subscription sequence %i", (seed: number): void => {
  const { events } = createHarness();
  const attached = new Set<number>();
  const subscriptions = new Map<number, EventSubscription>();
  for (let step = 0; step < SEQUENCE_STEPS; step += 1) {
    const index = (step * seed + Math.floor(step / PHASE_STEPS)) % OBSERVER_SLOTS;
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
});
