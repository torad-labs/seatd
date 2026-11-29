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

describe("after an exit the replay is the exit alone", () => {
  test("after an exit only the exit is replayed, never the dead episode's output", () => {
    harness.events.output(seat, encoder.encode("old work"));
    harness.events.exited(seat, exitWith(PREDECESSOR_EXIT_CODE, undefined));
    const observer = attachObserver();
    harness.events.subscribe(seat, { observer, replay: "history" });
    expect(kindsOf(observer.accepted)).toEqual(["exit"]);
  });

  test("a spawn for a name never seen before changes nothing", () => {
    harness.events.started(seat);
    const observer = attachObserver();
    harness.events.subscribe(seat, { observer, replay: "history" });
    harness.events.output(seat, encoder.encode("first"));
    expect(outputEvents(observer)).toEqual(["first"]);
  });
});

describe("retained terminals are bounded", () => {
  test("retained terminals are bounded, so the oldest exit is eventually forgotten", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, maxRetainedExits: 1 };
    const bounded = createHarness(limits);
    const older = seatNamed("builder-older");
    bounded.events.exited(older, exitWith(0, undefined));
    bounded.events.exited(seatNamed("builder-newer"), exitWith(0, undefined));
    const forgotten = attachObserver();
    bounded.events.subscribe(older, { observer: forgotten, replay: "history" });
    expect(forgotten.accepted).toHaveLength(0);
    const remembered = attachObserver();
    bounded.events.subscribe(seatNamed("builder-newer"), { observer: remembered, replay: "history" });
    expect(kindsOf(remembered.accepted)).toEqual(["exit"]);
  });

  test("a reused name at the retention limit keeps its newest exit", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, maxRetainedExits: 1 };
    const bounded = createHarness(limits);
    bounded.events.exited(seat, exitWith(0, undefined));
    bounded.events.output(seat, encoder.encode("new work"));
    bounded.events.exited(seat, exitWith(PREDECESSOR_EXIT_CODE, undefined));
    const late = attachObserver();
    bounded.events.subscribe(seat, { observer: late, replay: "history" });
    expect(kindsOf(late.accepted)).toEqual(["exit"]);
  });

  test("an evicted terminal goes away with its last observer", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, maxRetainedExits: 1 };
    const bounded = createHarness(limits);
    const older = seatNamed("builder-older");
    const newer = seatNamed("builder-newer");
    bounded.events.exited(older, exitWith(0, undefined));
    const watcher = attachObserver();
    const watching = bounded.events.subscribe(older, { observer: watcher, replay: "history" });
    expect(watching.ok).toBe(true);
    bounded.events.exited(newer, exitWith(0, undefined));
    if (watching.ok) {
      watching.value.unsubscribe();
    }
    const late = attachObserver();
    bounded.events.subscribe(older, { observer: late, replay: "history" });
    expect(late.accepted).toHaveLength(0);
    const kept = attachObserver();
    bounded.events.subscribe(newer, { observer: kept, replay: "history" });
    expect(kindsOf(kept.accepted)).toEqual(["exit"]);
  });
});

describe("a seat name reused after an exit", () => {
  test("a seat name reused after an exit replays nothing of its predecessor", () => {
    const watcher = attachObserver();
    subscribed(harness, watcher);
    harness.events.output(seat, encoder.encode("old work"));
    harness.events.exited(seat, exitWith(0, undefined));
    harness.events.output(seat, encoder.encode("new work"));
    const observer = attachObserver();
    harness.events.subscribe(seat, { observer, replay: "history" });
    expect(outputEvents(observer)).toEqual(["new work"]);
  });

  test("a raw attach to a respawned name before its first output stays on the new episode", () => {
    harness.events.output(seat, encoder.encode("old work"));
    harness.events.exited(seat, exitWith(PREDECESSOR_EXIT_CODE, undefined));
    harness.events.started(seat);
    const observer = attachObserver();
    harness.events.subscribe(seat, { observer, replay: "history" });
    expect(observer.accepted).toHaveLength(0);
    harness.events.output(seat, encoder.encode("new work"));
    expect(kindsOf(observer.accepted)).toEqual(["output"]);
    expect(outputEvents(observer)).toEqual(["new work"]);
  });

  test("a respawned name's own exit is the one a late observer learns", () => {
    harness.events.exited(seat, exitWith(PREDECESSOR_EXIT_CODE, undefined));
    harness.events.started(seat);
    harness.events.exited(seat, exitWith(RESPAWN_EXIT_CODE, undefined));
    const late = attachObserver();
    harness.events.subscribe(seat, { observer: late, replay: "history" });
    expect(late.accepted).toEqual([{ kind: "exit", seat, exit: exitWith(RESPAWN_EXIT_CODE, undefined) }]);
  });

  test("a respawned name holds one place in the retention queue, not one per episode", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, maxRetainedExits: 2 };
    const bounded = createHarness(limits);
    const other = seatNamed("builder-other");
    bounded.events.exited(seat, exitWith(0, undefined));
    bounded.events.started(seat);
    bounded.events.exited(seat, exitWith(RESPAWN_EXIT_CODE, undefined));
    bounded.events.exited(other, exitWith(OTHER_SEAT_EXIT_CODE, undefined));
    const late = attachObserver();
    bounded.events.subscribe(seat, { observer: late, replay: "history" });
    expect(late.accepted).toEqual([{ kind: "exit", seat, exit: exitWith(RESPAWN_EXIT_CODE, undefined) }]);
  });
});

describe("a detailed subscriber's retained exit", () => {
  test("is the latest generation's exit with its detail, and nothing the episode printed", () => {
    harness.events.output(seat, encoder.encode("old work"));
    harness.events.hashChanged(seat, SCREEN_HASH);
    harness.events.exited(seat, detailed);
    const late = subscriberObserver();
    harness.events.subscribe(seat, { observer: late, replay: "retainedExit" });
    expect(harness.events.hasRetainedExit(seat)).toBe(true);
    expect(late.accepted).toEqual([{ kind: "exit", seat, exit: detailed }]);
  });

  test("is nothing while the seat runs, and the live exit still arrives", () => {
    harness.events.output(seat, encoder.encode("work"));
    const early = subscriberObserver();
    harness.events.subscribe(seat, { observer: early, replay: "retainedExit" });
    expect(harness.events.hasRetainedExit(seat)).toBe(false);
    expect(early.accepted).toEqual([]);
    harness.events.exited(seat, detailed);
    expect(early.accepted).toEqual([{ kind: "exit", seat, exit: detailed }]);
  });

  test("is nothing once a spawn under the name launched its process", () => {
    harness.events.exited(seat, detailed);
    harness.events.started(seat);
    const late = subscriberObserver();
    harness.events.subscribe(seat, { observer: late, replay: "retainedExit" });
    expect(harness.events.hasRetainedExit(seat)).toBe(false);
    expect(late.accepted).toEqual([]);
  });

  test("is nothing once the exit falls out of retention", () => {
    const bounded = createHarness({ ...DEFAULT_EVENT_LIMITS, maxRetainedExits: 1 });
    bounded.events.exited(seat, detailed);
    bounded.events.exited(seatNamed("builder-newer"), exitWith(0, undefined));
    const late = subscriberObserver();
    bounded.events.subscribe(seat, { observer: late, replay: "retainedExit" });
    expect(bounded.events.hasRetainedExit(seat)).toBe(false);
    expect(late.accepted).toEqual([]);
  });
});

describe("a detailed subscriber's retained exit, held and withheld", () => {
  test("is never handed to a plain subscriber", () => {
    harness.events.exited(seat, detailed);
    const plain = subscriberObserver();
    harness.events.subscribe(seat, { observer: plain, replay: "none" });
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

  test("a name never seen has no retained exit", () => {
    expect(harness.events.hasRetainedExit(seatNamed("builder-unknown"))).toBe(false);
  });
});
