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
  subscribed,
} from "./_event-harness.ts";
import { createMemoryObserver, type MemoryObserver } from "./seat-observer.memory.ts";

/** A seat's exit code when it was killed with SIGKILL: 128 plus the signal's number. */
const SIGKILL_EXIT_CODE = 137;

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

const EVENT_CAP = 256;

function createSlowHarness(maxQueuedEvents = EVENT_CAP): {
  readonly slow: MemoryObserver;
  readonly fast: MemoryObserver;
} {
  // A budget of eight bytes: every chunk below overflows this observer and none overflows the other.
  const slow = createMemoryObserver({
    shouldReceiveOutput: true,
    maxQueuedBytes: 8,
    maxQueuedEvents,
  });
  const fast = attachObserver();
  subscribed(harness, slow);
  subscribed(harness, fast);
  return { slow, fast };
}

describe("a slow observer", () => {
  test("it is told it diverged exactly once, and its queued output is gone", () => {
    const { slow } = createSlowHarness(1);
    harness.events.output(seat, encoder.encode("small"));
    harness.events.output(seat, encoder.encode("over the cap"));
    harness.events.output(seat, encoder.encode("and more"));
    harness.events.output(seat, encoder.encode("and more still"));
    expect(kindsOf(slow.accepted)).toEqual(["output", "diverged"]);
    expect(kindsOf(slow.queued)).toEqual(["diverged"]);
    expect(outputEvents(slow)).toEqual(["small"]);
    // Overflowing the event budget on a hash notification cannot repeat the existing divergence.
    harness.events.hashChanged(seat, SCREEN_HASH);
    expect(kindsOf(slow.accepted)).toEqual(["output", "diverged"]);
    expect(slow.queued).toEqual([]);
  });

  test("a diverged observer still gets exit while a healthy peer misses no output", () => {
    const { slow, fast } = createSlowHarness();
    harness.events.output(seat, encoder.encode("over the cap"));
    harness.events.output(seat, encoder.encode("more"));
    harness.events.exited(seat, exitWith(SIGKILL_EXIT_CODE, "SIGKILL"));
    expect(outputEvents(slow)).toEqual([]);
    expect(kindsOf(slow.accepted)).toEqual(["diverged", "exit"]);
    expect(outputEvents(fast)).toEqual(["over the cap", "more"]);
    expect(kindsOf(fast.accepted)).toEqual(["output", "output", "exit"]);
  });
});

describe("a slow observer that drains", () => {
  test("draining restores only that observer, with or without a hash change between overflows", () => {
    const { slow, fast } = createSlowHarness();
    const stalled = createMemoryObserver({
      shouldReceiveOutput: true,
      maxQueuedBytes: 8,
      maxQueuedEvents: EVENT_CAP,
    });
    subscribed(harness, stalled);
    harness.events.output(seat, encoder.encode("over the cap"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged"]);
    slow.drain();
    harness.events.output(seat, encoder.encode("early"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged"]);
    harness.events.observerDrained(seat, slow);
    harness.events.output(seat, encoder.encode("hi"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged", "output"]);
    expect(outputEvents(slow)).toEqual(["hi"]);
    expect(kindsOf(stalled.accepted)).toEqual(["diverged"]);
    harness.events.output(seat, encoder.encode("over the cap again"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged", "output", "diverged"]);
    harness.events.hashChanged(seat, SCREEN_HASH);
    harness.events.output(seat, encoder.encode("hi"));
    expect(kindsOf(stalled.accepted)).toEqual(["diverged", "screenHashChange"]);
    stalled.drain();
    harness.events.observerDrained(seat, stalled);
    harness.events.output(seat, encoder.encode("back"));
    expect(outputEvents(stalled)).toEqual(["back"]);
    expect(outputEvents(slow)).toEqual(["hi"]);
    expect(outputEvents(fast)).toEqual(["over the cap", "early", "hi", "over the cap again", "hi", "back"]);
  });
});
