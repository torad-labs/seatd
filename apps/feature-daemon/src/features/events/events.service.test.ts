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
import { DEFAULT_EVENT_LIMITS, type EventLimits } from "./event.types.ts";

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

describe("output fan-out", () => {
  test("output reaches every subscribed attach observer", () => {
    const first = attachObserver();
    const second = attachObserver();
    subscribed(harness, first);
    subscribed(harness, second);
    harness.events.output(seat, encoder.encode("hello"));
    expect(outputEvents(first)).toEqual(["hello"]);
    expect(outputEvents(second)).toEqual(["hello"]);
  });

  test("a subscriber receives the output notification; the server encodes it payload-free", () => {
    const subscriber = subscriberObserver();
    subscribed(harness, subscriber);
    harness.events.output(seat, encoder.encode("hello"));
    // The service delivers the event itself. The payload-free wire shape lives one layer out: the
    // server encodes this through `eventFrame` (`server/SocketServer.kt:1229-1244`, `:472-475`).
    expect(kindsOf(subscriber.accepted)).toEqual(["output"]);
  });

  test("a subscriber still receives hash changes and the exit", () => {
    const subscriber = subscriberObserver();
    subscribed(harness, subscriber);
    harness.events.hashChanged(seat, SCREEN_HASH);
    harness.events.exited(seat, exitWith(0, undefined));
    expect(kindsOf(subscriber.accepted)).toEqual(["screenHashChange", "exit"]);
  });

  test("an observer of one seat hears nothing of another", () => {
    const observer = attachObserver();
    subscribed(harness, observer);
    harness.events.output(seatNamed("builder-b"), encoder.encode("elsewhere"));
    expect(observer.accepted).toHaveLength(0);
  });

  test("unsubscribing stops delivery", () => {
    const observer = attachObserver();
    const subscription = subscribed(harness, observer);
    harness.events.output(seat, encoder.encode("before"));
    subscription.unsubscribe();
    harness.events.output(seat, encoder.encode("after"));
    harness.events.hashChanged(seat, SCREEN_HASH);
    harness.events.exited(seat, exitWith(0, undefined));
    expect(outputEvents(observer)).toEqual(["before"]);
    expect(harness.events.observerCount(seat)).toBe(0);
  });

  test("unsubscribing twice is harmless", () => {
    const observer = attachObserver();
    const subscription = subscribed(harness, observer);
    subscription.unsubscribe();
    expect(() => subscription.unsubscribe()).not.toThrow();
  });
});

describe("observer failure isolation", () => {
  test("an observer that throws during delivery is isolated and healthy observers still receive events", () => {
    const throwing = {
      shouldReceiveOutput: true,
      deliver: (): never => {
        throw new Error("broken viewer socket");
      },
    };
    const healthy = attachObserver();
    const badSub = harness.events.subscribe(seat, { observer: throwing, replay: "none" });
    expect(badSub.ok).toBe(true);
    subscribed(harness, healthy);

    expect(() => harness.events.output(seat, encoder.encode("alive"))).not.toThrow();
    expect(() => harness.events.hashChanged(seat, SCREEN_HASH)).not.toThrow();
    expect(() => harness.events.exited(seat, exitWith(0, undefined))).not.toThrow();
    expect(outputEvents(healthy)).toEqual(["alive"]);
    expect(kindsOf(healthy.accepted)).toEqual(["output", "screenHashChange", "exit"]);
  });
});

describe("the observer cap", () => {
  test("the cap is refused, and the seat keeps the observers it has", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, maxObserversPerSeat: 2 };
    const capped = createHarness(limits);
    subscribed(capped, attachObserver());
    subscribed(capped, attachObserver());
    const refused = capped.events.subscribe(seat, { observer: attachObserver(), replay: "none" });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.error).toEqual({
      kind: "observerCapReached",
      seat,
      limit: 2,
    });
    expect(capped.events.observerCount(seat)).toBe(2);
  });

  test("a refused observer receives nothing", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, maxObserversPerSeat: 1 };
    const capped = createHarness(limits);
    subscribed(capped, attachObserver());
    const refusedObserver = attachObserver();
    capped.events.subscribe(seat, { observer: refusedObserver, replay: "none" });
    capped.events.output(seat, encoder.encode("hello"));
    expect(refusedObserver.accepted).toHaveLength(0);
  });
});

describe("the replay ring", () => {
  test("a replayed observer receives the seat's recent events before any live one", () => {
    harness.events.output(seat, encoder.encode("first"));
    harness.events.hashChanged(seat, SCREEN_HASH);
    const observer = attachObserver();
    const subscription = harness.events.subscribe(seat, { observer, replay: "history" });
    expect(subscription.ok).toBe(true);
    harness.events.output(seat, encoder.encode("live"));
    expect(kindsOf(observer.accepted)).toEqual(["output", "screenHashChange", "output"]);
    expect(outputEvents(observer)).toEqual(["first", "live"]);
  });

  test("an observer that asks for no replay starts at the live edge", () => {
    harness.events.output(seat, encoder.encode("before"));
    const observer = attachObserver();
    subscribed(harness, observer);
    expect(observer.accepted).toHaveLength(0);
  });

  test("the ring evicts its oldest entries at the byte budget", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, replayBytes: 10 };
    const small = createHarness(limits);
    small.events.output(seat, encoder.encode("aaaaa"));
    small.events.output(seat, encoder.encode("bbbbb"));
    small.events.output(seat, encoder.encode("ccccc"));
    const observer = attachObserver();
    small.events.subscribe(seat, { observer, replay: "history" });
    expect(outputEvents(observer)).toEqual(["bbbbb", "ccccc"]);
  });

  test("the ring evicts its oldest entries at the event budget", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, replayEvents: 2 };
    const small = createHarness(limits);
    small.events.output(seat, encoder.encode("one"));
    small.events.hashChanged(seat, 1);
    small.events.hashChanged(seat, 2);
    const observer = attachObserver();
    small.events.subscribe(seat, { observer, replay: "history" });
    expect(kindsOf(observer.accepted)).toEqual(["screenHashChange", "screenHashChange"]);
  });
});

describe("the replay ring's budgets", () => {
  test("a chunk larger than the whole budget is trimmed to its tail, so the budget holds", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, replayBytes: 4 };
    const small = createHarness(limits);
    small.events.output(seat, encoder.encode("aaaa"));
    small.events.output(seat, encoder.encode("bbbbbbbbbb"));
    const observer = attachObserver();
    small.events.subscribe(seat, { observer, replay: "history" });
    expect(outputEvents(observer)).toEqual(["bbbb"]);
  });

  test("a tiny chunk trims the oldest output's head instead of evicting a screenful", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, replayBytes: 10 };
    const small = createHarness(limits);
    small.events.output(seat, encoder.encode("aaaaa"));
    small.events.output(seat, encoder.encode("bbbbb"));
    small.events.output(seat, encoder.encode("X"));
    const observer = attachObserver();
    small.events.subscribe(seat, { observer, replay: "history" });
    expect(outputEvents(observer)).toEqual(["aaaa", "bbbbb", "X"]);
  });

  test("a trim cut lands on a UTF-8 boundary so the retained tail stays decodable", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, replayBytes: 5 };
    const small = createHarness(limits);
    small.events.output(seat, encoder.encode("éé"));
    small.events.output(seat, encoder.encode("ab"));
    const observer = attachObserver();
    small.events.subscribe(seat, { observer, replay: "history" });
    expect(outputEvents(observer)).toEqual(["é", "ab"]);
  });
});
