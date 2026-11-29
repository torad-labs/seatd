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
import type { SeatEvent } from "./event.types.ts";
import { createMemoryObserver, type MemoryObserver } from "./seat-observer.memory.ts";

/** A seat's exit code when it was killed with SIGKILL: 128 plus the signal's number. */
const SIGKILL_EXIT_CODE = 137;
const BYTES_PER_KIBIBYTE = 1024;
const BYTES_PER_MEBIBYTE: number = BYTES_PER_KIBIBYTE * BYTES_PER_KIBIBYTE;
/** One PTY read in the volume test: 64 KiB. */
const CHUNK_KIBIBYTES = 64;
const CHUNK_BYTES: number = CHUNK_KIBIBYTES * BYTES_PER_KIBIBYTE;
/** Eighty such reads add up to 5 MiB, past the legacy's 4 MiB backlog cap. */
const CHUNK_COUNT = 80;
/** The room an observer needs for one chunk past the legacy's cap: 8 MiB, in a 16 MiB queue. */
const ROOMY_CHUNK_MEBIBYTES = 8;
const ROOMY_QUEUE_MEBIBYTES = 16;

let harness: Harness;

beforeEach(() => {
  harness = createHarness();
});

function createSlowHarness(): { readonly slow: MemoryObserver; readonly fast: MemoryObserver } {
  // A budget of eight bytes: every chunk below overflows this observer and none overflows the other.
  const slow = createMemoryObserver({
    shouldReceiveOutput: true,
    maxQueuedBytes: 8,
    maxQueuedEvents: 256,
  });
  const fast = attachObserver();
  subscribed(harness, slow);
  subscribed(harness, fast);
  return { slow, fast };
}

function outputByteLength(event: SeatEvent): number {
  if (event.kind === "output") {
    return event.bytes.length;
  }
  return 0;
}

describe("a slow observer", () => {
  test("it is told it diverged exactly once, and its queued output is gone", () => {
    const { slow } = createSlowHarness();
    harness.events.output(seat, encoder.encode("small"));
    harness.events.output(seat, encoder.encode("over the cap"));
    harness.events.output(seat, encoder.encode("and more"));
    harness.events.output(seat, encoder.encode("and more still"));
    expect(kindsOf(slow.accepted)).toEqual(["output", "diverged"]);
    expect(kindsOf(slow.queued)).toEqual(["diverged"]);
  });

  test("a diverged observer receives no further output", () => {
    const { slow } = createSlowHarness();
    harness.events.output(seat, encoder.encode("over the cap"));
    harness.events.output(seat, encoder.encode("more"));
    expect(outputEvents(slow)).toEqual([]);
    expect(kindsOf(slow.accepted)).toEqual(["diverged"]);
  });

  test("one slow observer does not cost the others their output", () => {
    const { fast } = createSlowHarness();
    harness.events.output(seat, encoder.encode("over the cap"));
    harness.events.output(seat, encoder.encode("more"));
    expect(outputEvents(fast)).toEqual(["over the cap", "more"]);
  });

  test("a diverged observer still learns the seat exited", () => {
    const { slow } = createSlowHarness();
    harness.events.output(seat, encoder.encode("over the cap"));
    harness.events.exited(seat, exitWith(SIGKILL_EXIT_CODE, "SIGKILL"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged", "exit"]);
  });
});

describe("a slow observer that drains", () => {
  test("an observer that drains receives output again without a hash change", () => {
    const { slow } = createSlowHarness();
    harness.events.output(seat, encoder.encode("over the cap"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged"]);
    slow.drain();
    harness.events.observerDrained(seat, slow);
    harness.events.output(seat, encoder.encode("hi"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged", "output"]);
    expect(outputEvents(slow)).toEqual(["hi"]);
    harness.events.output(seat, encoder.encode("over the cap again"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged", "output", "diverged"]);
  });

  test("draining without telling the service leaves output suppressed", () => {
    const { slow } = createSlowHarness();
    harness.events.output(seat, encoder.encode("over the cap"));
    slow.drain();
    harness.events.output(seat, encoder.encode("hi"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged"]);
  });

  test("a hash change it takes while diverged does not let output through before it drains", () => {
    const { slow } = createSlowHarness();
    harness.events.output(seat, encoder.encode("over the cap"));
    harness.events.hashChanged(seat, SCREEN_HASH);
    harness.events.output(seat, encoder.encode("hi"));
    expect(kindsOf(slow.accepted)).toEqual(["diverged", "screenHashChange"]);
    slow.drain();
    harness.events.observerDrained(seat, slow);
    harness.events.output(seat, encoder.encode("hi"));
    expect(outputEvents(slow)).toEqual(["hi"]);
  });
});

describe("output volume", () => {
  test("a seat that writes far past the legacy's 4 MiB backlog cap streams every byte to an observer that keeps up", () => {
    const observer = attachObserver();
    subscribed(harness, observer);
    const chunk = new Uint8Array(CHUNK_BYTES);
    let received = 0;
    for (let sent = 0; sent < CHUNK_COUNT; sent += 1) {
      harness.events.output(seat, chunk);
      received += observer.queued.reduce((sum, event) => sum + outputByteLength(event), 0);
      observer.drain();
    }
    expect(received).toBe(CHUNK_COUNT * chunk.length);
    expect(kindsOf(observer.accepted).every((kind) => kind === "output")).toBe(true);
  });

  test("one chunk larger than the legacy's backlog cap reaches an observer with room for it", () => {
    const roomy = createMemoryObserver({
      shouldReceiveOutput: true,
      maxQueuedBytes: ROOMY_QUEUE_MEBIBYTES * BYTES_PER_MEBIBYTE,
      maxQueuedEvents: 256,
    });
    subscribed(harness, roomy);
    harness.events.output(seat, new Uint8Array(ROOMY_CHUNK_MEBIBYTES * BYTES_PER_MEBIBYTE));
    expect(roomy.accepted).toHaveLength(1);
    const [only] = roomy.accepted;
    if (only?.kind !== "output") {
      throw new Error("the accepted event was not the output chunk");
    }
    expect(only.bytes.length).toBe(ROOMY_CHUNK_MEBIBYTES * BYTES_PER_MEBIBYTE);
  });
});
