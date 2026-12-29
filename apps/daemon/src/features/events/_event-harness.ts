import { seatNamed } from "#kernel/_seat-names.ts";
import {
  DEFAULT_EVENT_LIMITS,
  type EventLimits,
  type ScopedSeatEvent,
  type SeatEvent,
  type SeatExitNotice,
} from "./event.types.ts";
import { createEventService, type EventService, type EventSubscription } from "./events.service.ts";
import { ATTACH_OBSERVER_LIMITS, createMemoryObserver, type MemoryObserver } from "./seat-observer.memory.ts";
import type { ScopedSeatObserver } from "./seat-observer.port.ts";

export const encoder = new TextEncoder();

/** A hash the screen reports. The tests read only that a hash change happened, never its value. */
export const SCREEN_HASH = 7;

/** An exit notice. The events service carries its detail without reading it. */
export function exitWith(code: number | undefined, signal: string | undefined): SeatExitNotice {
  return { code, signal, end: "natural", pid: 4242, labels: {} };
}

export interface Harness {
  readonly events: EventService;
}

export function createHarness(limits: EventLimits = DEFAULT_EVENT_LIMITS): Harness {
  return { events: createEventService({ limits }) };
}

export function attachObserver(): MemoryObserver {
  return createMemoryObserver({ shouldReceiveOutput: true, ...ATTACH_OBSERVER_LIMITS });
}

export function subscriberObserver(): MemoryObserver {
  return createMemoryObserver({ shouldReceiveOutput: false, ...ATTACH_OBSERVER_LIMITS });
}

/** A scoped subscriber that takes every event it is handed, and those events, oldest first. */
export function collectingObserver(): {
  readonly observer: ScopedSeatObserver;
  readonly received: readonly ScopedSeatEvent[];
} {
  const received: ScopedSeatEvent[] = [];
  return {
    received,
    observer: {
      deliver(event: ScopedSeatEvent): "queued" {
        received.push(event);
        return "queued";
      },
    },
  };
}

export const seat = seatNamed("builder-a");

export function subscribed(harness: Harness, observer: MemoryObserver): EventSubscription {
  const subscription = harness.events.subscribe(seat, { observer, replay: "none" });
  if (!subscription.ok) {
    throw new Error("expected the subscription to be accepted");
  }
  return subscription.value;
}

export function outputEvents(observer: MemoryObserver): readonly string[] {
  return observer.accepted.flatMap((event: SeatEvent): string[] => {
    if (event.kind === "output") {
      return [new TextDecoder().decode(event.bytes)];
    }
    return [];
  });
}

export function kindsOf(events: readonly SeatEvent[]): readonly string[] {
  return events.map((event) => event.kind);
}
