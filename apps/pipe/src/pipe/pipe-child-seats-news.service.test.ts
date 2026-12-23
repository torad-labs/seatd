import { expect, jest, test } from "bun:test";
import { ok, type Result } from "@seatd/protocol/protocol-result";
import type { ObservedExit } from "@seatd/protocol/verb-kill-episode";
import type { SeatRow } from "@seatd/protocol/verb-results-roster";
import { makeRow } from "./_pipe-child-seat-fixtures.ts";
import { createChildSeatWatcher } from "./pipe-child-seats.service.ts";
import type { ChildSeatClient } from "./pipe-child-seats.types.ts";
import { createStdoutRelay } from "./pipe-stdout-relay.service.ts";

/*
 * When the watcher reads the roster of the seats a Desktop session's program started: on its old clock, here made
 * short, unless the daemon's news of those seats is heard, and then on the news and on a safety pass while no task
 * runs. Anything that leaves the watcher unsure (a task running, news no longer heard, a read that could not run)
 * keeps the old clock.
 */

const CLOCK_MS = 20;
const SAFETY_PASS_MS = 60_000;
/** Longer than several turns of the old clock, for a case that then shows no further read. */
const WATCH_MS = 200;
const CLOCK_READS_AT_LEAST = 4;
/** More promise turns than one read and its rescheduling take. */
const TURNS_PER_READ = 20;
/** A safety pass long against the old clock. */
const SHORT_SAFETY_PASS_MS = 100;

interface Watched {
  readonly watcher: ReturnType<typeof createChildSeatWatcher>;
  readonly rows: { current: readonly SeatRow[] };
  readonly reads: { count: number };
  readonly reachable: { isUp: boolean };
}

function watched(listed?: () => Promise<readonly SeatRow[]>, safetyPassMs = SAFETY_PASS_MS): Watched {
  const rows: { current: readonly SeatRow[] } = { current: [] };
  const reads = { count: 0 };
  const reachable: { isUp: boolean } = { isUp: true };
  const client: ChildSeatClient = {
    listSeats: (): Promise<readonly SeatRow[]> => {
      reads.count += 1;
      return listed?.() ?? Promise.resolve(rows.current);
    },
    killEpisode: (): Promise<Result<ObservedExit | undefined, string>> => Promise.resolve(ok(undefined)),
  };
  const watcher = createChildSeatWatcher({
    source: {
      parentSeat: "parent",
      isDone: false,
      client: (): ChildSeatClient | undefined => {
        if (!reachable.isUp) {
          return undefined;
        }
        return client;
      },
    },
    stdout: createStdoutRelay((): void => undefined, { initialSessionId: "session" }),
    pollMs: CLOCK_MS,
    safetyPassMs,
  });
  return { watcher, rows, reads, reachable };
}

/** Until the watcher has read the roster this often: a loaded machine turns its clock late. */
async function readsReach(reads: { readonly count: number }, count: number): Promise<void> {
  while (reads.count < count) {
    await Bun.sleep(1);
  }
}

const RUNNING = makeRow({ seat: "helper", id: "seat_5", requester: "seat:parent" });

test("with the news heard and no task running, the roster is read when the news begins and on each news", async () => {
  const { watcher, reads } = watched();
  watcher.hearsNews(true);
  await Bun.sleep(WATCH_MS);
  expect(reads.count).toBe(1);
  watcher.onNews();
  await Bun.sleep(WATCH_MS);
  expect(reads.count).toBe(2);
  watcher.stop();
});

test("while a task runs, the roster is read on the old clock though the news is heard", async () => {
  const { watcher, rows, reads } = watched();
  rows.current = [RUNNING];
  watcher.hearsNews(true);
  await readsReach(reads, CLOCK_READS_AT_LEAST);
  expect(reads.count).toBeGreaterThanOrEqual(CLOCK_READS_AT_LEAST);
  watcher.stop();
});

test("news no longer heard brings the old clock back at once", async () => {
  const { watcher, reads } = watched();
  watcher.hearsNews(true);
  await Bun.sleep(WATCH_MS);
  expect(reads.count).toBe(1);
  watcher.hearsNews(false);
  await readsReach(reads, 1 + CLOCK_READS_AT_LEAST);
  expect(reads.count).toBeGreaterThanOrEqual(1 + CLOCK_READS_AT_LEAST);
  watcher.stop();
});

test("news heard again is read at once, as after a new connection", async () => {
  const { watcher, reads } = watched();
  watcher.hearsNews(true);
  await Bun.sleep(WATCH_MS);
  watcher.hearsNews(false);
  const before = reads.count;
  watcher.hearsNews(true);
  await Bun.sleep(CLOCK_MS / 2);
  expect(reads.count).toBe(before + 1);
  watcher.stop();
});

test("a read that cannot run keeps the old clock until one runs", async () => {
  const { watcher, reads, reachable } = watched();
  reachable.isUp = false;
  watcher.hearsNews(true);
  watcher.onNews();
  await Bun.sleep(WATCH_MS);
  expect(reads.count).toBe(0);
  reachable.isUp = true;
  await Bun.sleep(WATCH_MS);
  expect(reads.count).toBe(1);
  watcher.stop();
});

/** Lets a read that began, and what it sets going when it ends, run to their ends. */
async function readEnds(): Promise<void> {
  for (let turn = 0; turn < TURNS_PER_READ; turn += 1) {
    await Promise.resolve();
  }
}

// On a clock the test moves: the old clock and the safety pass differ only in how soon the next read comes.
test("a safety pass that fails after a clean read brings the old clock back", async () => {
  jest.useFakeTimers();
  try {
    const listing: { isFailing: boolean } = { isFailing: false };
    const { watcher, reads } = watched((): Promise<readonly SeatRow[]> => {
      if (listing.isFailing) {
        return Promise.reject(new Error("the daemon went away"));
      }
      return Promise.resolve([]);
    }, SHORT_SAFETY_PASS_MS);
    watcher.hearsNews(true);
    await readEnds();
    expect(reads.count).toBe(1);
    listing.isFailing = true;
    jest.advanceTimersByTime(SHORT_SAFETY_PASS_MS);
    await readEnds();
    expect(reads.count).toBe(2);
    for (let tick = 0; tick < CLOCK_READS_AT_LEAST; tick += 1) {
      jest.advanceTimersByTime(CLOCK_MS);
      await readEnds();
    }
    expect(reads.count).toBe(2 + CLOCK_READS_AT_LEAST);
    watcher.stop();
  } finally {
    jest.useRealTimers();
  }
});

test("news that comes while the roster is read is read once more after it", async () => {
  const pending = Promise.withResolvers<readonly SeatRow[]>();
  let isFirst = true;
  const { watcher, reads } = watched((): Promise<readonly SeatRow[]> => {
    if (isFirst) {
      isFirst = false;
      return pending.promise;
    }
    return Promise.resolve([]);
  });
  watcher.hearsNews(true);
  watcher.onNews();
  watcher.onNews();
  expect(reads.count).toBe(1);
  pending.resolve([]);
  await Bun.sleep(WATCH_MS);
  expect(reads.count).toBe(2);
  watcher.stop();
});
