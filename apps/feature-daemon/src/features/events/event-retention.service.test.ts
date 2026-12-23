import { beforeEach, describe, expect, test } from "bun:test";
import {
  attachObserver,
  createHarness,
  encoder,
  exitWith,
  type Harness,
  kindsOf,
  outputEvents,
  SCREEN_HASH,
  seat,
  seatNamed,
  subscribed,
  subscriberObserver,
} from "./_event-harness.ts";
import {
  DEFAULT_EVENT_LIMITS,
  type EventLimits,
  type SeatEvent,
  type SeatExitNotice,
} from "./event.types.ts";
import type { EventSubscription } from "./events.service.ts";
import type { SeatObserver } from "./seat-observer.port.ts";

/** The exit codes the tests tell apart: the exit of a predecessor, of the respawn, and of another seat. */
const PREDECESSOR_EXIT_CODE = 3;
const RESPAWN_EXIT_CODE = 5;
const OTHER_SEAT_EXIT_CODE = 7;

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

const detailed: SeatExitNotice = {
  code: undefined,
  signal: "SIGKILL",
  end: "killed",
  pid: 41_522,
  labels: { episodeLabel: "ep-41" },
};

describe("retained terminals are bounded", () => {
  test("evicted exits cannot be replayed, whether or not an observer was present when they aged out", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, maxRetainedExits: 1 };
    const { events } = createHarness(limits);
    const first = seatNamed("builder-first");
    const watched = seatNamed("builder-watched");
    const last = seatNamed("builder-last");
    events.exited(first, exitWith(0, undefined));
    events.exited(watched, exitWith(0, undefined));
    const watcher = attachObserver();
    const subscription = events.subscribe(watched, { observer: watcher, replay: "history" });
    if (!subscription.ok) {
      throw new Error("observer refused");
    }
    expect(kindsOf(watcher.accepted)).toEqual(["exit"]);
    events.exited(last, exitWith(0, undefined));
    subscription.value.unsubscribe();
    for (const evicted of [first, watched]) {
      const forgotten = attachObserver();
      const late = subscriberObserver();
      events.subscribe(evicted, { observer: forgotten, replay: "history" });
      events.subscribe(evicted, { observer: late, replay: "retainedExit" });
      expect(events.hasRetainedExit(evicted)).toBe(false);
      expect(forgotten.accepted).toEqual([]);
      expect(late.accepted).toEqual([]);
    }
    const remembered = attachObserver();
    events.subscribe(last, { observer: remembered, replay: "history" });
    expect(kindsOf(remembered.accepted)).toEqual(["exit"]);
  });
});

describe("a seat name reused after an exit", () => {
  test("output starts a fresh episode even without a start notice, replacing the retained exit", () => {
    const bounded = createHarness({ ...DEFAULT_EVENT_LIMITS, maxRetainedExits: 1 });
    const watcher = attachObserver();
    subscribed(bounded, watcher);
    bounded.events.output(seat, encoder.encode("old work"));
    bounded.events.exited(seat, exitWith(PREDECESSOR_EXIT_CODE, undefined));
    bounded.events.output(seat, encoder.encode("new work"));
    const observer = attachObserver();
    bounded.events.subscribe(seat, { observer, replay: "history" });
    expect(observer.accepted).toEqual([{ kind: "output", seat, bytes: encoder.encode("new work") }]);
    expect(outputEvents(watcher)).toEqual(["old work", "new work"]);
    bounded.events.exited(seat, exitWith(RESPAWN_EXIT_CODE, undefined));
    const late = attachObserver();
    bounded.events.subscribe(seat, { observer: late, replay: "history" });
    expect(late.accepted).toEqual([{ kind: "exit", seat, exit: exitWith(RESPAWN_EXIT_CODE, undefined) }]);
  });

  test("a respawn clears its old history immediately and holds only one retention slot", () => {
    const { events } = createHarness({ ...DEFAULT_EVENT_LIMITS, maxRetainedExits: 2 });
    const other = seatNamed("builder-other");
    events.exited(other, exitWith(OTHER_SEAT_EXIT_CODE, undefined));
    events.output(seat, encoder.encode("old work"));
    events.exited(seat, exitWith(PREDECESSOR_EXIT_CODE, undefined));
    events.started(seat);
    const observer = attachObserver();
    events.subscribe(seat, { observer, replay: "history" });
    const late = subscriberObserver();
    events.subscribe(seat, { observer: late, replay: "retainedExit" });
    expect(events.hasRetainedExit(seat)).toBe(false);
    expect(late.accepted).toEqual([]);
    expect(observer.accepted).toHaveLength(0);
    events.output(seat, encoder.encode("new work"));
    expect(kindsOf(observer.accepted)).toEqual(["output"]);
    expect(outputEvents(observer)).toEqual(["new work"]);
    events.exited(seat, exitWith(RESPAWN_EXIT_CODE, undefined));
    const replay = attachObserver();
    events.subscribe(seat, { observer: replay, replay: "history" });
    expect(replay.accepted).toEqual([{ kind: "exit", seat, exit: exitWith(RESPAWN_EXIT_CODE, undefined) }]);
    expect(events.hasRetainedExit(other)).toBe(true);
    // A third exit now evicts the other seat, not the respawn.
    events.exited(seatNamed("builder-c"), exitWith(0, undefined));
    expect(events.hasRetainedExit(other)).toBe(false);
    expect(events.hasRetainedExit(seat)).toBe(true);
  });
});

describe("a detailed subscriber's retained exit", () => {
  test("live and replaying observers see the same exit, without replaying stale output", () => {
    expect(harness.events.hasRetainedExit(seat)).toBe(false);
    harness.events.started(seat);
    harness.events.output(seat, encoder.encode("old work"));
    harness.events.hashChanged(seat, SCREEN_HASH);
    const early = subscriberObserver();
    harness.events.subscribe(seat, { observer: early, replay: "retainedExit" });
    expect(harness.events.hasRetainedExit(seat)).toBe(false);
    expect(early.accepted).toEqual([]);

    harness.events.exited(seat, detailed);
    expect(harness.events.hasRetainedExit(seat)).toBe(true);
    expect(early.accepted).toEqual([{ kind: "exit", seat, exit: detailed }]);

    const late = subscriberObserver();
    const history = attachObserver();
    const plain = subscriberObserver();
    harness.events.subscribe(seat, { observer: late, replay: "retainedExit" });
    harness.events.subscribe(seat, { observer: history, replay: "history" });
    harness.events.subscribe(seat, { observer: plain, replay: "none" });
    expect(late.accepted).toEqual(early.accepted);
    expect(history.accepted).toEqual(early.accepted);
    expect(plain.accepted).toEqual([]);
  });

  test("is kept when the exit ends the last observer's stream inside its own delivery", () => {
    // The server's stream unsubscribes as it takes the exit, as every stream an exit ends does.
    let subscription: EventSubscription | undefined;
    const ending: SeatObserver = {
      shouldReceiveOutput: false,
      deliver: (event: SeatEvent): "queued" => {
        if (event.kind === "exit") {
          subscription?.unsubscribe();
        }
        return "queued";
      },
    };
    const subscribedFirst = harness.events.subscribe(seat, { observer: ending, replay: "none" });
    if (!subscribedFirst.ok) {
      throw new Error("the first observer was refused");
    }
    subscription = subscribedFirst.value;
    harness.events.exited(seat, detailed);
    expect(harness.events.observerCount(seat)).toBe(0);
    expect(harness.events.hasRetainedExit(seat)).toBe(true);
    const late = subscriberObserver();
    harness.events.subscribe(seat, { observer: late, replay: "retainedExit" });
    expect(late.accepted).toEqual([{ kind: "exit", seat, exit: detailed }]);
  });
});
