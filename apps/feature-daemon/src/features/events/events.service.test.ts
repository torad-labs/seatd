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

test("the cap is per seat and unsubscribing twice releases only one observer's place", () => {
  const capped = createHarness({ ...DEFAULT_EVENT_LIMITS, maxObserversPerSeat: 2 });
  const first = attachObserver();
  const second = attachObserver();
  const extra = attachObserver();
  const initial = subscribed(capped, extra);
  initial.unsubscribe();
  initial.unsubscribe();
  expect(capped.events.observerCount(seat)).toBe(0);
  const one = subscribed(capped, first);
  const two = subscribed(capped, second);
  expect(capped.events.subscribe(seat, { observer: extra, replay: "none" })).toEqual({
    ok: false,
    error: { kind: "observerCapReached", seat, limit: 2 },
  });

  expect(capped.events.observerCount(seat)).toBe(2);
  const other = seatNamed("builder-b");
  const peer = attachObserver();
  expect(capped.events.subscribe(other, { observer: peer, replay: "none" }).ok).toBe(true);
  capped.events.output(other, encoder.encode("elsewhere"));
  capped.events.output(seat, encoder.encode("hello"));
  expect(outputEvents(first)).toEqual(["hello"]);
  expect(outputEvents(second)).toEqual(["hello"]);
  expect(extra.accepted).toHaveLength(0);
  one.unsubscribe();
  one.unsubscribe();
  expect(capped.events.observerCount(seat)).toBe(1);
  const subscriber = subscriberObserver();
  const replacement = subscribed(capped, subscriber);
  two.unsubscribe();
  expect(capped.events.viewerCount(seat)).toBe(0);
  capped.events.output(seat, encoder.encode("after"));
  capped.events.hashChanged(seat, SCREEN_HASH);
  capped.events.exited(seat, exitWith(0, undefined));
  expect(kindsOf(subscriber.accepted)).toEqual(["output", "screenHashChange", "exit"]);
  expect(outputEvents(subscriber)).toEqual(["after"]);
  expect(kindsOf(first.accepted)).toEqual(["output"]);
  expect(kindsOf(second.accepted)).toEqual(["output"]);
  expect(extra.accepted).toEqual([]);
  expect(outputEvents(peer)).toEqual(["elsewhere"]);
  replacement.unsubscribe();
  expect(capped.events.observerCount(seat)).toBe(0);
});

describe("the replay ring", () => {
  test("a replayed observer receives the seat's recent events before any live one", () => {
    harness.events.output(seat, encoder.encode("first"));
    harness.events.hashChanged(seat, SCREEN_HASH);
    const observer = attachObserver();
    const liveOnly = attachObserver();
    subscribed(harness, liveOnly);
    const subscription = harness.events.subscribe(seat, { observer, replay: "history" });
    expect(subscription.ok).toBe(true);
    harness.events.output(seat, encoder.encode("live"));
    expect(kindsOf(observer.accepted)).toEqual(["output", "screenHashChange", "output"]);
    expect(outputEvents(observer)).toEqual(["first", "live"]);
    expect(kindsOf(liveOnly.accepted)).toEqual(["output"]);
    expect(outputEvents(liveOnly)).toEqual(["live"]);
  });

  test("the ring evicts its oldest entries at the event budget", () => {
    const limits: EventLimits = { ...DEFAULT_EVENT_LIMITS, replayEvents: 2 };
    const small = createHarness(limits);
    small.events.output(seat, encoder.encode("one"));
    small.events.hashChanged(seat, 1);
    small.events.hashChanged(seat, 2);
    const observer = attachObserver();
    small.events.subscribe(seat, { observer, replay: "history" });
    expect(observer.accepted).toEqual([
      { kind: "screenHashChange", seat, hash: 1 },
      { kind: "screenHashChange", seat, hash: 2 },
    ]);
  });
});

describe("the replay ring's budgets", () => {
  test("byte overflow evicts whole chunks then trims only the oldest tail, never the live stream", () => {
    const small = createHarness({ ...DEFAULT_EVENT_LIMITS, replayBytes: 10 });
    small.events.output(seat, encoder.encode("aaaaa"));
    small.events.output(seat, encoder.encode("bcdef"));
    small.events.output(seat, encoder.encode("ghijk"));
    const atLimit = attachObserver();
    small.events.subscribe(seat, { observer: atLimit, replay: "history" });
    expect(outputEvents(atLimit)).toEqual(["bcdef", "ghijk"]);

    small.events.output(seat, encoder.encode("X"));
    const trimmed = attachObserver();
    small.events.subscribe(seat, { observer: trimmed, replay: "history" });
    expect(outputEvents(trimmed)).toEqual(["cdef", "ghijk", "X"]);

    small.events.output(seat, encoder.encode("discard-0123456789"));
    const tail = attachObserver();
    small.events.subscribe(seat, { observer: tail, replay: "history" });
    expect(outputEvents(tail)).toEqual(["0123456789"]);
    expect(outputEvents(atLimit)).toEqual(["bcdef", "ghijk", "X", "discard-0123456789"]);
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
