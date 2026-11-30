import { expect, test } from "bun:test";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { LIVE_PROCESS, seatNamed } from "./_status-world.ts";
import { createStatusService, type StatusService } from "./status.service.ts";
import type { StatusActivityState } from "./status.types.ts";
import { createStatusActivityMemory, type StatusActivityMemory } from "./status-activity.memory.ts";
import { createStatusDeclarationsMemory } from "./status-declarations.memory.ts";
import { createStatusEpisodesMemory } from "./status-episodes.memory.ts";
import { createStatusProcessMemory } from "./status-process.memory.ts";
import { createStatusScreenMemory } from "./status-screen.memory.ts";
import { createStatusTranscriptMemory } from "./status-transcript.memory.ts";

/*
 * What list shows beside a seat whose files turn slow to read, or stop answering (10-hot-path-and-performance.md,
 * Readings): a list never waits on a seat it has a reading of, so it never waits on one seat's reading for another
 * seat's row; each row carries its own seat's newest reading, and only the slow seat's row is held back or unknown.
 */

const printer = seatNamed("printer");
const slow = seatNamed("slow");
/** A reading of a seat whose files answer each read after about 1.4 s, a little under the 2 s that pauses it. */
const READ_MS = 1400;
/** A seat's reading reads its processes and then its transcript. */
const READING_MS: number = 2 * READ_MS;
/** Far longer than the lists are asked for: a reading that never finishes. */
const NEVER_MS = 60_000;
/** How long nobody asks list before the slow seat's files slow down: its reading is no longer fresh. */
const QUIET_MS = 3500;
const LIST_EVERY_MS = 100;
/** How often a watcher asks the slow seat's status. */
const STATUS_EVERY_MS = 1000;
/** How long the lists are asked for, and when in that time the printer starts working. */
const LISTING_MS = 10_000;
const STARTS_AT_MS = 4000;
const WORKING_WITHIN_MS = 2000;
/** When the printer starts working while a list waits for the slow seat's first reading. */
const MIDWAY_MS = 500;
/** Enough turns of the microtask queue for a call that waits on nothing to answer. */
const SETTLE_TURNS = 20;

interface World {
  readonly service: StatusService;
  readonly activity: StatusActivityMemory;
  readonly clock: ManualClock;
}

function world(): World {
  const clock = createManualClock();
  const process = createStatusProcessMemory();
  process.set(printer, { ...LIVE_PROCESS, pid: 1 });
  process.set(slow, { ...LIVE_PROCESS, pid: 2 });
  const activity = createStatusActivityMemory(clock);
  const service = createStatusService({
    process,
    screen: createStatusScreenMemory(),
    episodes: createStatusEpisodesMemory(),
    declarations: createStatusDeclarationsMemory(),
    transcript: createStatusTranscriptMemory(),
    activity,
    clock,
  });
  return { service, activity, clock };
}

async function settled(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

/** The list's rows if it answered without the clock moving on, or undefined while it still waits. */
async function answeredAtOnce(
  answer: Promise<StatusActivityState[]>,
): Promise<StatusActivityState[] | undefined> {
  let states: StatusActivityState[] | undefined;
  let failure: unknown;
  void answer.then(
    (value) => {
      states = value;
    },
    (error: unknown) => {
      failure = error;
    },
  );
  await settled();
  if (failure !== undefined) {
    throw failure;
  }
  return states;
}

/** What the lists asked beside the slow seat answered, and how long the printer took to show it started working. */
interface Listed {
  /** The rows of the list asked while both seats' files answered. */
  readonly before: readonly StatusActivityState[] | undefined;
  /** Each list's rows, or undefined for one that had not answered without the clock moving on. */
  readonly rows: readonly (readonly StatusActivityState[] | undefined)[];
  readonly workingAfterMs: number;
}

/**
 * Both seats are read while their files answer, nobody asks list for a while, then the slow seat's readings take
 * `readingMs` from then on, and one client asks list again and again while a watcher asks the slow seat's status.
 */
async function listsBesideSlowSeat(readingMs: number): Promise<Listed> {
  const { service, activity, clock } = world();
  const before = await answeredAtOnce(service.activityStatesOf([printer, slow]));
  clock.advance(QUIET_MS);
  activity.readsTake(slow, readingMs);
  const rows: (readonly StatusActivityState[] | undefined)[] = [];
  let workingAfterMs = Number.POSITIVE_INFINITY;
  for (let at = 0; at < LISTING_MS; at += LIST_EVERY_MS) {
    if (at % STATUS_EVERY_MS === 0) {
      void service.status(slow).catch((error: unknown) => {
        reportError(error);
      });
    }
    if (at === STARTS_AT_MS) {
      activity.set(printer, "working");
    }
    const states = await answeredAtOnce(service.activityStatesOf([printer, slow]));
    rows.push(states);
    if (at >= STARTS_AT_MS && states?.[0] === "working") {
      workingAfterMs = Math.min(workingAfterMs, at - STARTS_AT_MS);
    }
    clock.advance(LIST_EVERY_MS);
    await settled();
  }
  return { before, rows, workingAfterMs };
}

test("beside a seat whose files turn slow after a quiet while, every list answers at once with the seat's last reading", async () => {
  const { before, rows, workingAfterMs } = await listsBesideSlowSeat(READING_MS);
  expect(before).toEqual(["idle", "idle"]);
  // A list that waited on the slow seat's reading would not have answered without the clock moving on.
  expect(rows.filter((states) => states?.[1] !== "idle")).toEqual([]);
  expect(workingAfterMs).toBeLessThanOrEqual(WORKING_WITHIN_MS);
});

test("beside a seat whose files stop answering, every list answers at once, its row held back and then unknown", async () => {
  const { before, rows, workingAfterMs } = await listsBesideSlowSeat(NEVER_MS);
  expect(before).toEqual(["idle", "idle"]);
  expect(rows.filter((states) => states === undefined)).toEqual([]);
  const slowRows = rows.map((states) => states?.[1]);
  expect(slowRows[0]).toBe("idle");
  expect(slowRows.at(-1)).toBe("unknown");
  expect(slowRows.filter((state) => state !== "idle" && state !== "unknown")).toEqual([]);
  expect(workingAfterMs).toBeLessThanOrEqual(WORKING_WITHIN_MS);
});

test("a list that waits for a seat's first reading answers every other seat's newest reading, taken meanwhile", async () => {
  const { service, activity, clock } = world();
  expect(await answeredAtOnce(service.activityStatesOf([printer]))).toEqual(["idle"]);
  activity.readsTake(slow, READ_MS);
  const listed = service.activityStatesOf([printer, slow]);
  clock.advance(MIDWAY_MS);
  activity.set(printer, "working");
  expect((await service.status(printer)).ok).toBe(true);
  clock.advance(READ_MS - MIDWAY_MS);
  expect(await listed).toEqual(["working", "idle"]);
});

test("a list row carries what the daemon assessed beside the word protocol 1 reports, from one reading", async () => {
  const { service, activity } = world();
  activity.set(printer, "working");
  activity.set(slow, "unobserved");
  const listed = await service.listedActivitiesOf([printer, slow]);
  expect(listed).toEqual([
    { reported: "working", assessed: "working" },
    { reported: "working", assessed: "unknown" },
  ]);
  expect(await service.activityStatesOf([printer, slow])).toEqual(["working", "working"]);
});

test("a seat with no reading to list has no assessed state, and is reported unknown", async () => {
  const { service } = world();
  expect(await service.listedActivitiesOf([seatNamed("nobody")])).toEqual([
    { reported: "unknown", assessed: undefined },
  ]);
});
