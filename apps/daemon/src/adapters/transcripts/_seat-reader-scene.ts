import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  type ScriptedReader,
  type ScriptedSeatReaders,
  scriptedSeatReaders,
} from "./_scripted-seat-readers.ts";
import { createSeatReader } from "./seat-reader.adapter.ts";
import type { SeatReader, SeatTable, TranscriptAsk } from "./seat-reader.types.ts";

/*
 * The daemon's seat reader as its tests drive it (seat-reader.adapter.test.ts): the daemon's own code over a clock the
 * test advances and readers the test answers, beside two seats, "fast" and "slow". The test says when time passes and
 * when each reader's read ends, and a read took as long as the clock says, so what it sees never depends on how
 * quickly a machine runs.
 */

const FAST_PID = 4001;
const SLOW_PID = 4002;
/** How long the clock moves between one look at the readers and the next while the test waits for an event. */
const STEP_MS = 50;
const WARNING_MESSAGE = "a seat's files did not answer the seat reader in time; it is not read for a while";
const START_FAILURE_MESSAGE = "a seat reader ended on its own; another takes its place";
const SLOW_ASK: TranscriptAsk = { record: { timestamp: "at", rules: [] }, hasAssistant: false };

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

const FAST = seatNamed("fast");
const SLOW = seatNamed("slow");

interface Scene {
  readonly clock: ManualClock;
  readonly logger: MemoryLogger;
  readonly readers: ScriptedSeatReaders;
  readonly reader: SeatReader;
  /** Reads the fast seat's processes. */
  askFast(): Promise<unknown>;
  /** Reads the slow seat's transcript. */
  askSlow(): Promise<unknown>;
  /** A transcript that can be handed to another reader while the slow seat's file is blocked. */
  askFastTranscript(): Promise<unknown>;
  /** A process query for the same seat as the slow transcript. */
  askSlowProcesses(): Promise<unknown>;
  /** Lets the daemon's side do what is due now: orders go to readers, readers start. */
  settle(): void;
  /** Moves the clock on, a little at a time, until `done`; says how long that took, and fails past `limitMs`. */
  advanceUntil(done: () => boolean, limitMs: number): number;
  /** The reader, not ended, whose next order is of this seat: the one that would answer it next. */
  readerOn(seat: SeatName): ScriptedReader | undefined;
  /** The readers, not ended, holding an order of this seat they have not answered. */
  holdersOf(seat: SeatName): readonly ScriptedReader[];
  /** How many orders of this seat the daemon sent any reader. */
  sentOf(seat: SeatName): number;
  /** Answers the order of the reader whose next order is of this seat, its read as long as the clock says. */
  answer(seat: SeatName): void;
  /** The daemon's own loop stood still for `ms`: its time moves on and no timer of its runs, nor the readers'. */
  stall(ms: number): void;
  /** Answers every order that is left, quickly, as the readers still on stale ones would. */
  drain(): void;
  /** The seats the reader has paused, by its log. */
  pausedSeats(): readonly unknown[];
  /** How many readers have ended before they were ready. */
  startsFailed(): number;
  close(): Promise<void>;
}

/** Moves the clock on, a little at a time, until `done`; says how long that took, and fails past `limitMs`. */
function advanceUntil(clock: ManualClock, until: { done(): boolean; readonly limitMs: number }): number {
  const startedAt = clock.monotonicMs();
  clock.advance(0);
  while (!until.done()) {
    if (clock.monotonicMs() - startedAt >= until.limitMs) {
      throw new Error(`what the test waits for had not happened ${until.limitMs} ms of the clock later`);
    }
    clock.advance(STEP_MS);
  }
  return clock.monotonicMs() - startedAt;
}

function answerAll(readers: readonly ScriptedReader[]): void {
  for (const each of readers) {
    while (each.unanswered().length > 0) {
      each.answerOldest();
    }
  }
}

/** The clock the daemon's side keeps: the test's clock, and time the daemon's loop can lose on top of it. */
function daemonClockOf(clock: ManualClock): { readonly clock: Clock; stall(ms: number): void } {
  let stalledMs = 0;
  return {
    clock: {
      now: (): number => clock.now(),
      monotonicMs: (): number => clock.monotonicMs() + stalledMs,
      setTimer: (ms: number, run: () => void): TimerId => clock.setTimer(ms, run),
      clearTimer: (id: TimerId): void => {
        clock.clearTimer(id);
      },
      defer: (run: () => void): void => {
        clock.defer(run);
      },
    },
    stall: (ms: number): void => {
      stalledMs += ms;
    },
  };
}

/** A table with an empty row for each seat asked about, and nothing else. */
function tableOf(asked: readonly SeatName[]): SeatTable {
  const row = { declaration: undefined, launchEnv: undefined, process: undefined, binding: undefined };
  return { seats: Object.fromEntries(asked.map((seat) => [seat, row])), seatProcesses: [], layouts: {} };
}

function sceneOf(): Scene {
  const clock = createManualClock();
  const logger = createMemoryLogger();
  const readers = scriptedSeatReaders(clock);
  const daemon = daemonClockOf(clock);
  const reader = createSeatReader({
    start: readers.start,
    clock: daemon.clock,
    homeDir: "/home/seat",
    logger,
    tableOf,
    recordRunningSession: (): void => undefined,
  });
  const alive = (): readonly ScriptedReader[] => readers.started.filter((each) => !each.isKilled());
  const readerOn = (seat: SeatName): ScriptedReader | undefined =>
    alive().find((each) => each.unanswered()[0]?.seat === seat);
  const settle = (): void => {
    clock.advance(0);
  };
  return {
    clock,
    logger,
    readers,
    reader,
    askFast: () => reader.processes(FAST, { owner: { pid: FAST_PID }, isFresh: false }),
    askSlow: () => reader.transcript(SLOW, SLOW_ASK),
    askFastTranscript: () => reader.transcript(FAST, { hasAssistant: false }),
    askSlowProcesses: () => reader.processes(SLOW, { owner: { pid: SLOW_PID }, isFresh: true }),
    settle,
    advanceUntil: (done: () => boolean, limitMs: number): number => advanceUntil(clock, { done, limitMs }),
    readerOn,
    holdersOf: (seat: SeatName) =>
      alive().filter((each) => each.unanswered().some((order) => order.seat === seat)),
    sentOf: (seat: SeatName): number =>
      readers.started.flatMap((each) => each.received).filter((order) => order.seat === seat).length,
    answer: (seat: SeatName): void => {
      const holder = readerOn(seat);
      if (holder === undefined) {
        throw new Error(`no reader is on an order of ${seat}`);
      }
      holder.answerOldest();
    },
    stall: (ms: number): void => {
      daemon.stall(ms);
    },
    drain: (): void => {
      answerAll(alive());
    },
    pausedSeats: () =>
      logger
        .lines()
        .filter((line) => line.level === "warn" && line.message === WARNING_MESSAGE)
        .map((line) => line.fields?.seat),
    startsFailed: (): number => logger.errors().filter((message) => message === START_FAILURE_MESSAGE).length,
    close: (): Promise<void> => reader.close(),
  };
}

export { FAST, type Scene, SLOW, sceneOf };
