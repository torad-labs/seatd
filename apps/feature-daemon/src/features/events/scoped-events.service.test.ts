import { describe, expect, test } from "bun:test";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { DEFAULT_EVENT_LIMITS, type DeliveryOutcome, type ScopedSeatEvent } from "./event.types.ts";
import { createEventService } from "./events.service.ts";
import type { ScopedSeatObserver } from "./seat-observer.port.ts";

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
    expect(third).toEqual({
      ok: false,
      error: { kind: "scopedObserverCapReached", limit: 2, isOutputTaker: true },
    });
    if (first.ok) {
      first.value.unsubscribe();
    }
    expect(events.subscribeScoped({ deliver: () => "queued" }).ok).toBe(true);
  });
});
describe("scoped subscribers that narrow their kinds", () => {
  test("a subscriber that leaves out output counts against its own, larger cap", () => {
    const limits = { ...DEFAULT_EVENT_LIMITS, maxObserversPerSeat: 1, maxOutputFreeScopedObservers: 2 };
    const events = createEventService({ limits });
    const exitsOnly = new Set(["exit"] as const);
    const outputTaker = events.subscribeScoped({ deliver: () => "queued" });
    const quietFirst = events.subscribeScoped({ kinds: exitsOnly, deliver: () => "queued" });
    const quietSecond = events.subscribeScoped({ kinds: exitsOnly, deliver: () => "queued" });
    expect([outputTaker.ok, quietFirst.ok, quietSecond.ok]).toEqual([true, true, true]);
    expect(events.subscribeScoped({ kinds: exitsOnly, deliver: () => "queued" })).toEqual({
      ok: false,
      error: { kind: "scopedObserverCapReached", limit: 2, isOutputTaker: false },
    });
    expect(events.subscribeScoped({ kinds: new Set(["output"] as const), deliver: () => "queued" })).toEqual({
      ok: false,
      error: { kind: "scopedObserverCapReached", limit: 1, isOutputTaker: true },
    });
    if (outputTaker.ok) {
      outputTaker.value.unsubscribe();
    }
    expect(events.subscribeScoped({ deliver: () => "queued" }).ok).toBe(true);
  });
});

describe("what a narrowed scoped subscriber hears", () => {
  test("an event no subscriber wants is never numbered, so a stream of exits counts from its first exit", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const received: ScopedSeatEvent[] = [];
    events.subscribeScoped({
      kinds: new Set(["exit"] as const),
      deliver(event: ScopedSeatEvent): "queued" {
        received.push(event);
        return "queued";
      },
    });
    const seat = seatNamed("worker-n");
    events.spawned(seat, { pid: FIRST_PID, group: undefined, isPipe: false, requester: "host" });
    events.output(seat, UTF8.encode("left-out"));
    events.activityChanged(seat, "idle");
    events.exited(seat, { code: 0, signal: undefined, end: "natural", pid: FIRST_PID, labels: {} });
    expect(received.map((event) => [event.kind, event.seq, event.requester])).toEqual([["exit", 1, "host"]]);
  });

  test("hears only the kinds it named, and a diverged notice whatever it named", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const received: ScopedSeatEvent[] = [];
    events.subscribeScoped({
      kinds: new Set(["spawned", "exit"] as const),
      deliver(event: ScopedSeatEvent): DeliveryOutcome {
        received.push(event);
        if (event.kind === "spawned") {
          return "overflow";
        }
        return "queued";
      },
    });
    const seat = seatNamed("worker-k");
    events.spawned(seat, { pid: FIRST_PID, group: "workers", isPipe: false, requester: "seat:lead" });
    events.output(seat, UTF8.encode("left-out"));
    events.activityChanged(seat, "idle");
    events.exited(seat, { code: 0, signal: undefined, end: "natural", pid: FIRST_PID, labels: {} });
    expect(received.map((event) => [event.kind, event.requester])).toEqual([
      ["spawned", "seat:lead"],
      ["diverged", "seat:lead"],
      ["exit", "seat:lead"],
    ]);
  });
});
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

describe("scoped event generation metadata", () => {
  test("a same-name replacement never inherits the predecessor's metadata or activity", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const { received, observer } = collectingObserver();
    events.subscribeScoped(observer);

    const seat = seatNamed("worker-c");
    events.spawned(seat, { pid: FIRST_PID, group: "workers", isPipe: false });
    events.output(seat, UTF8.encode("predecessor-chunk"));
    // A same-name replacement whose screen failed to open: started fires, spawned never does.
    events.started(seat);
    events.output(seat, UTF8.encode("replacement-output"));
    events.activityChanged(seat, "idle");
    events.exited(seat, {
      code: 1,
      signal: undefined,
      end: "natural",
      pid: SECOND_PID,
      labels: {},
    });

    const output = received.filter((event) => event.kind === "output");
    expect(output.map((event) => event.group)).toEqual(["workers", undefined]);
    expect(output.map((event) => event.pid)).toEqual([FIRST_PID, undefined]);
    const exit = received.find((event) => event.kind === "exit");
    expect(exit?.group).toBeUndefined();
    expect(exit?.pid).toBe(SECOND_PID);
  });

  test("an adopted seat, started without spawned, emits no metadata and no stale activity", () => {
    const events = createEventService({ limits: DEFAULT_EVENT_LIMITS });
    const { received, observer } = collectingObserver();
    events.subscribeScoped(observer);

    const seat = seatNamed("worker-d");
    // The adoption path: started fires for a generation that exists, spawned never does.
    events.started(seat);
    events.output(seat, UTF8.encode("adopted-output"));
    events.activityChanged(seat, "working");
    events.activityChanged(seat, "idle");
    events.exited(seat, { code: 0, signal: undefined, end: "natural", pid: FIRST_PID, labels: {} });

    expect(received.map((event) => event.kind)).toEqual(["output", "activity", "activity", "exit"]);
    expect(received.every((event) => event.group === undefined)).toBe(true);
    expect(received.every((event) => event.isPipe === undefined)).toBe(true);
    expect(received.find((event) => event.kind === "activity")?.pid).toBeUndefined();
    const exit = received.find((event) => event.kind === "exit");
    expect(exit?.pid).toBe(FIRST_PID);
  });
});
