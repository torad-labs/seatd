import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { DEFAULT_EVENT_LIMITS, type ScopedSeatEvent } from "./event.types.ts";
import { createEventService } from "./events.service.ts";
import type { ScopedSeatObserver } from "./seat-observer.port.ts";

/*
 * What a scoped subscriber hears of the state the daemon assessed. `activity` keeps protocol 1's words, which report
 * an assessment of unknown as `working`. A subscriber that asked for the assessed state is also told when that
 * changes while the word stays, so it can tell a seat found working from one the daemon cannot read.
 */

const FIRST_PID = 1001;
const SECOND_PID = 2002;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad test seat ${raw}`);
  }
  return parsed.value;
}

function collectingObserver(): {
  readonly observer: ScopedSeatObserver;
  readonly received: ScopedSeatEvent[];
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

/** What each delivered activity event says: the word every subscriber hears, and what the reading assessed. */
function activityWords(received: readonly ScopedSeatEvent[]): string[] {
  return received
    .filter((event) => event.kind === "activity")
    .map((event) => `${event.activity}/${event.assessed}`);
}

describe("the assessed state a reading carries", () => {
  test("a subscriber that asked hears a change of the assessed state while the word stays, and one that did not hears neither", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const asked = collectingObserver();
    const plain = collectingObserver();
    events.subscribeScoped({ ...asked.observer, takesAssessed: true });
    events.subscribeScoped(plain.observer);

    const seat = seatNamed("worker-e");
    events.spawned(seat, { pid: FIRST_PID, group: undefined, isPipe: false });
    // A reading that assessed nothing reports working, as a seat that spawned does; the next assesses working.
    events.activityChanged(seat, "working", { assessed: "unknown" });
    events.activityChanged(seat, "working");
    events.activityChanged(seat, "working");
    events.activityChanged(seat, "working", { assessed: "unknown" });
    events.activityChanged(seat, "idle");

    expect(activityWords(asked.received)).toEqual(["working/working", "working/unknown", "idle/idle"]);
    expect(activityWords(plain.received)).toEqual(["idle/idle"]);
  });

  test("a reading that assesses nothing, right after a spawn that assessed nothing, is no news to anyone", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const asked = collectingObserver();
    events.subscribeScoped({ ...asked.observer, takesAssessed: true });

    const seat = seatNamed("worker-f");
    events.spawned(seat, { pid: FIRST_PID, group: undefined, isPipe: false });
    events.activityChanged(seat, "working", { assessed: "unknown" });

    expect(activityWords(asked.received)).toEqual([]);
  });

  test("a new generation forgets what the seat was assessed, so its first reading is news again", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const asked = collectingObserver();
    events.subscribeScoped({ ...asked.observer, takesAssessed: true });

    const seat = seatNamed("worker-g");
    events.spawned(seat, { pid: FIRST_PID, group: undefined, isPipe: false });
    events.activityChanged(seat, "working");
    events.exited(seat, { code: 0, signal: undefined, end: "natural", pid: FIRST_PID, labels: {} });
    events.started(seat);
    events.spawned(seat, { pid: SECOND_PID, group: undefined, isPipe: false });
    events.activityChanged(seat, "working");

    expect(activityWords(asked.received)).toEqual(["working/working", "working/working"]);
  });
});
