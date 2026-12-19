import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { DEFAULT_EVENT_LIMITS, type DeliveryOutcome, type ScopedSeatEvent } from "./event.types.ts";
import { createEventService } from "./events.service.ts";

const FIRST_PID = 1001;
const SECOND_PID = 2002;
const EXPECTED_COUNT = 5;
const SEQ_TWO = 2;
const SEQ_THREE = 3;
const SEQ_FOUR = 4;
const SEQ_FIVE = 5;
const UTF8 = new TextEncoder();

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad test seat ${raw}`);
  }
  return parsed.value;
}

describe("scoped event delivery on EventService", () => {
  test("delivers spawned, activity, output, and exit with strictly increasing seq", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const received: ScopedSeatEvent[] = [];
    const sub = events.subscribeScoped({
      deliver(event: ScopedSeatEvent): "queued" {
        received.push(event);
        return "queued";
      },
    });
    expect(sub.ok).toBe(true);
    expect(events.scopedObserverCount()).toBe(1);

    const seat = seatNamed("worker-a");
    events.spawned(seat, { pid: FIRST_PID, group: "workers", isPipe: false });
    events.output(seat, UTF8.encode("secret-bytes-never-forwarded"));
    events.activityChanged(seat, "working");
    events.activityChanged(seat, "idle");
    events.activityChanged(seat, "idle");
    events.activityChanged(seat, "waiting");
    events.exited(seat, {
      code: 0,
      signal: undefined,
      end: "natural",
      pid: FIRST_PID,
      labels: {},
      group: "workers",
      isPipe: false,
    });
    events.activityChanged(seat, "dead");

    expect(received.map((event) => ({ kind: event.kind, activity: event.activity, seq: event.seq }))).toEqual(
      [
        { kind: "spawned", activity: "working", seq: 1 },
        { kind: "output", activity: "working", seq: SEQ_TWO },
        { kind: "activity", activity: "idle", seq: SEQ_THREE },
        { kind: "activity", activity: "waiting", seq: SEQ_FOUR },
        { kind: "exit", activity: "dead", seq: SEQ_FIVE },
      ],
    );
    if (sub.ok) {
      sub.value.unsubscribe();
    }
    expect(events.scopedObserverCount()).toBe(0);
    events.output(seat, UTF8.encode("after-unsubscribe"));
    expect(received).toHaveLength(EXPECTED_COUNT);
  });
});

describe("scoped event backpressure and caps", () => {
  test("emits diverged on overflow, pauses droppable events until drain, and still delivers exit", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const received: ScopedSeatEvent[] = [];
    let shouldOverflow = true;
    const observer = {
      deliver(event: ScopedSeatEvent): DeliveryOutcome {
        received.push(event);
        if (event.kind === "output" && shouldOverflow) {
          return "overflow";
        }
        return "queued";
      },
    };
    expect(events.subscribeScoped(observer).ok).toBe(true);

    const seat = seatNamed("worker-b");
    events.output(seat, UTF8.encode("chunk-1"));
    events.output(seat, UTF8.encode("chunk-2"));
    events.activityChanged(seat, "idle");
    events.exited(seat, { code: 1, signal: undefined, end: "natural", pid: SECOND_PID, labels: {} });
    expect(received.map((event) => event.kind)).toEqual(["output", "diverged", "exit"]);

    shouldOverflow = false;
    events.scopedObserverDrained(observer);
    events.output(seat, UTF8.encode("chunk-3"));
    expect(received.map((event) => event.kind)).toEqual(["output", "diverged", "exit", "output"]);
  });

  test("enforces maxObserversPerSeat cap for scoped observers", () => {
    const events = createEventService({ limits: { ...DEFAULT_EVENT_LIMITS, maxObserversPerSeat: 2 } });
    const first = events.subscribeScoped({ deliver: () => "queued" });
    const second = events.subscribeScoped({ deliver: () => "queued" });
    const third = events.subscribeScoped({ deliver: () => "queued" });
    expect(first.ok).toBe(true);
    expect(second.ok).toBe(true);
    expect(third).toEqual({ ok: false, error: { kind: "scopedObserverCapReached", limit: 2 } });
    if (first.ok) {
      first.value.unsubscribe();
    }
    expect(events.subscribeScoped({ deliver: () => "queued" }).ok).toBe(true);
  });
});
