import { expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { memoryReaders } from "./_seat-reader-channels.ts";
import type { ProcessObservation, ProcessObserver, ProcessOwner } from "./process-observation.types.ts";
import { createSeatReader } from "./seat-reader.adapter.ts";
import { type ReaderChannel, serveSeatReader } from "./seat-reader-child.adapter.ts";

/*
 * How long each read took, as the seat reader's own code says it and the daemon's code takes it (10-hot-path-and-
 * performance.md, A seat whose files do not answer). The daemon's code and the reader's both run, over a channel in
 * memory, on one clock the test moves: the slow seat's processes are observed by an observer that moves the clock
 * while it looks, and nothing else takes time. So each read took as long as the test made it, whatever the machine.
 */

/** Far from zero, so a time that is read off the clock rather than taken between two reads shows. */
const CLOCK_START_MS = 1_000_000;
const SLOW_PID = 4001;
const FAST_PID = 4002;
/** Past the reader's 2 s, and under the 5 s after which a reader is taken to be stuck. */
const SLOW_READ_MS = 2300;
const UNKNOWN: ProcessObservation = { kind: "unknown", sampledAt: 0, reason: "scripted" };

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

/** The host's process reads, an edge: looking at the slow seat's process takes the time the test says. */
function observerTaking(options: {
  readonly slowPid: number;
  readonly ms: number;
  look(ms: number): void;
}): ProcessObserver {
  return {
    observe: (owner: ProcessOwner): ProcessObservation => {
      if (owner.pid === options.slowPid) {
        options.look(options.ms);
      }
      return UNKNOWN;
    },
    revalidate: (): boolean => false,
    writers: () => ({ kind: "unknown" }),
    startAs: (): undefined => undefined,
  };
}

test("the reader tells each order's own time, and the daemon pauses the seat whose read was slow and no other", async () => {
  const clock = createManualClock(CLOCK_START_MS);
  const logger = createMemoryLogger();
  let closes = 0;
  const readers = memoryReaders((channel: ReaderChannel): void => {
    serveSeatReader({
      observerOf: () =>
        observerTaking({
          slowPid: SLOW_PID,
          ms: SLOW_READ_MS,
          look: (ms: number): void => clock.advance(ms),
        }),
      monotonicMs: () => clock.monotonicMs(),
      channel,
      onClosed: (): void => {
        closes += 1;
      },
    });
  });
  const reader = createSeatReader({
    start: readers.start,
    clock,
    homeDir: "/home/seat",
    logger,
    tableOf: () => ({ seats: {}, seatProcesses: [], layouts: {} }),
    recordRunningSession: (): void => undefined,
  });
  const slow = reader.processes(seatNamed("slow"), { owner: { pid: SLOW_PID }, isFresh: false });
  const fast = reader.processes(seatNamed("fast"), { owner: { pid: FAST_PID }, isFresh: false });
  // The daemon and the reader take turns until neither has anything left to say.
  for (;;) {
    clock.advance(0);
    if (!readers.hasPending()) {
      break;
    }
    readers.deliver();
  }
  expect(await slow).toBeDefined();
  expect(await fast).toBeDefined();
  // The first reader read both orders of one batch: the first took as long as the clock moved, the next took none,
  // and so does the one it is sent again once it is free.
  const told = (readers.started[0]?.answers ?? []).flatMap((answer) => {
    if (answer.kind === "processes") {
      return [answer.tookMs];
    }
    return [];
  });
  expect(told.slice(0, 2)).toEqual([SLOW_READ_MS, 0]);
  expect(told.every((tookMs, index) => index === 0 || tookMs === 0)).toBe(true);
  const paused = logger.lines().filter((line) => line.level === "warn");
  expect(paused.map((line) => line.fields?.seat)).toEqual(["slow"]);
  expect(paused[0]?.fields?.waitedMs).toBe(SLOW_READ_MS);
  // When the daemon closes, each reader is told its channel has closed, and does what it does then.
  await reader.close();
  readers.deliver();
  expect(closes).toBe(readers.started.length);
  expect(closes).toBeGreaterThan(0);
});
