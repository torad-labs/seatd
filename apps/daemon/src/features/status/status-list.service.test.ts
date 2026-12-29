import { expect, test } from "bun:test";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { SeatName } from "#kernel/seat-name.ts";
import { LIVE_PROCESS, seatNamed } from "./_status-world.ts";
import { createStatusService, type StatusService } from "./status.service.ts";
import type { StatusActivityState } from "./status.types.ts";
import { createStatusActivityMemory, type StatusActivityMemory } from "./status-activity.memory.ts";
import { createStatusDeclarationsMemory } from "./status-declarations.memory.ts";
import { createStatusEpisodesMemory } from "./status-episodes.memory.ts";
import { createStatusProcessMemory, type StatusProcessMemory } from "./status-process.memory.ts";
import { createStatusScreenMemory } from "./status-screen.memory.ts";
import { createStatusTranscriptMemory } from "./status-transcript.memory.ts";

/*
 * What list shows beside a seat whose files turn slow to read, or stop answering (10-hot-path-and-performance.md,
 * Readings): a list never waits on a seat it has a reading of, so it never waits on one seat's reading for another
 * seat's row; each row carries its own seat's newest reading, and only the slow seat's row is held back or unknown.
 * Nor does a list ask the host anything of a seat whose reading is fresh, however often it is asked.
 */

const printer = seatNamed("printer");
const slow = seatNamed("slow");
const stuck = seatNamed("stuck");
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
/** An age at which a reading is still fresh, and one at which it no longer is: a reading is fresh for about a second. */
const FRESH_MS = 300;
const STALE_MS = 3000;
/** Enough turns of the microtask queue for a call that waits on nothing to answer. */
const SETTLE_TURNS = 20;

interface World {
  readonly service: StatusService;
  readonly process: StatusProcessMemory;
  readonly activity: StatusActivityMemory;
  readonly clock: ManualClock;
}

function world(): World {
  const clock = createManualClock();
  const process = createStatusProcessMemory();
  process.set(printer, { ...LIVE_PROCESS, pid: 1 });
  process.set(slow, { ...LIVE_PROCESS, pid: 2 });
  process.set(stuck, { ...LIVE_PROCESS, pid: 3 });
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
  return { service, process, activity, clock };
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

test("lists never block as a slow seat refreshes, a stalled seat expires and a third starts working", async () => {
  const { service, activity, clock } = world();
  const seats = [printer, slow, stuck];
  expect(await answeredAtOnce(service.activityStatesOf(seats))).toEqual(["idle", "idle", "idle"]);
  clock.advance(QUIET_MS);
  activity.readsTake(slow, READING_MS);
  activity.readsTake(stuck, NEVER_MS);
  const rows: (readonly StatusActivityState[] | undefined)[] = [];
  const pending: Promise<unknown>[] = [];
  let workingAfterMs = Number.POSITIVE_INFINITY;
  for (let at = 0; at < LISTING_MS; at += LIST_EVERY_MS) {
    if (at % STATUS_EVERY_MS === 0) {
      pending.push(service.status(slow), service.status(stuck));
    }
    if (at === STARTS_AT_MS) {
      activity.set(printer, "working");
    }
    const states = await answeredAtOnce(service.activityStatesOf(seats));
    rows.push(states);
    if (at >= STARTS_AT_MS && states?.[0] === "working") {
      workingAfterMs = Math.min(workingAfterMs, at - STARTS_AT_MS);
    }
    clock.advance(LIST_EVERY_MS);
    await settled();
  }
  // Drain the last status requests as well, so a late rejection cannot escape this test.
  clock.advance(NEVER_MS);
  await Promise.all(pending);
  expect(rows.filter((states) => states?.[1] !== "idle")).toEqual([]);
  const stalled = rows.map((states) => states?.[2]);
  expect(stalled[0]).toBe("idle");
  expect(stalled.at(-1)).toBe("unknown");
  expect(new Set(stalled)).toEqual(new Set(["idle", "unknown"]));
  expect(stalled.lastIndexOf("idle")).toBe(stalled.indexOf("unknown") - 1);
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
  const seats = [printer, seatNamed("nobody"), slow];
  expect(await service.listedActivitiesOf(seats)).toEqual([
    { reported: "working", assessed: "working", hasChangedScope: false },
    { reported: "unknown", assessed: undefined, hasChangedScope: false },
    { reported: "working", assessed: "unknown", hasChangedScope: false },
  ]);
  expect(await service.activityStatesOf(seats)).toEqual(["working", "unknown", "working"]);
});

/** Whether each seat's program changed scope, as a list of `seats` says it now. */
async function changedScopes(
  service: StatusService,
  seats: readonly SeatName[],
): Promise<readonly boolean[]> {
  return (await service.listedActivitiesOf(seats)).map((listed) => listed.hasChangedScope);
}

test("a list says a program changed scope from the seat's reading, which it takes again only once it is not fresh", async () => {
  const { service, process, clock } = world();
  const seats = [printer, slow];
  expect(await changedScopes(service, seats)).toEqual([false, false]);
  process.changeScope(printer);
  clock.advance(FRESH_MS);
  expect(await changedScopes(service, seats)).toEqual([false, false]);
  clock.advance(STALE_MS);
  // The list that finds a reading not fresh answers it, and has a new one taken.
  await changedScopes(service, seats);
  await settled();
  expect(await changedScopes(service, seats)).toEqual([true, false]);
});

test("a list never says of a seat's next program that it changed scope because the one before it had", async () => {
  const { service, process } = world();
  process.changeScope(printer);
  expect(await changedScopes(service, [printer])).toEqual([true]);
  process.set(printer, { ...LIVE_PROCESS, pid: 4 });
  expect(await changedScopes(service, [printer])).toEqual([false]);
});
