import { afterAll, describe, expect, test } from "bun:test";
import { createDaemonRunRepositorySqlite } from "#adapters/sqlite/daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "#adapters/sqlite/episode.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import {
  type DaemonConnection,
  holdWriteLock,
  newSeatdFile,
  openDaemonConnection,
  seatStoresOver,
} from "./_seatd-file.ts";

/*
 * The seat service over `seatd.db`, the stores the daemon root builds in production: the episodes and
 * the journal on one SQLite connection, sharing its transaction. The disk's failure is
 * SQLite's own: a trigger makes the database refuse every journal insert, as a full or broken disk
 * refuses a write, so the stamp's UPDATE that ran before it is undone by the real rollback, or, with the
 * database a file, another process holds its write lock, so the stamp itself is refused SQLITE_BUSY.
 */

/** How long a drain may take before a seat it waits on counts as unsettled. */
const DRAIN_DEADLINE_MS = 15_000;
/** A pid no daemon run in these tests was recorded with, for reading the file back. */
const READER_PID = 1;

const cleanup = new DisposableStack();
afterAll(() => {
  cleanup.dispose();
});

function refuseJournalInserts(seatd: SeatdDatabase): void {
  seatd.database.run(
    "CREATE TRIGGER refuse_journal BEFORE INSERT ON journal BEGIN SELECT RAISE(ABORT, 'disk I/O error'); END",
  );
}

function acceptJournalInserts(seatd: SeatdDatabase): void {
  seatd.database.run("DROP TRIGGER refuse_journal");
}

/** A labeled seat killed while the database refuses the journal line of its `killed` stamp. */
async function killedWhileRefused(world: SeatWorld, seatd: SeatdDatabase): Promise<EpisodeId> {
  const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
  const watched = world.watch(seat.seat);
  refuseJournalInserts(seatd);
  await world.seats.kill(seat.seat);
  await until(() => exitsHeard(watched).length === 1);
  if (seat.episode === undefined) {
    throw new Error("the spawn opened no episode");
  }
  return seat.episode;
}

describe("the seat service over seatd.db, when the disk refuses a stamp's journal line", () => {
  test("a stamp whose journal line the database refuses leaves neither the stamp nor the line, and lands at drain once it is taken", async () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const world = createSeatWorld({ stores: seatStoresOver(seatd) });
    const episode = await killedWhileRefused(world, seatd);
    expect(seatd.database.inTransaction).toBe(false);
    expect(world.stampOf(episode)).toBeUndefined();
    expect(world.episodes.hasLabel("ep-1")).toBe(true);
    // Only the labels stamped at spawn, before the disk began refusing.
    expect(world.journalKinds()).toEqual(["episode_labels_stamped"]);
    expect(world.seats.list()).toEqual([]);

    acceptJournalInserts(seatd);
    expect(await world.seats.drain({ deadlineMs: 15_000 })).toEqual({ unsettled: 0 });
    expect(world.stampOf(episode)).toMatchObject({ reason: "killed" });
    expect(world.episodes.hasLabel("ep-1")).toBe(false);
    expect(world.journal.lines().map((line) => [line.kind, line.episode])).toEqual([
      ["episode_labels_stamped", episode],
      ["episode_terminated", episode],
    ]);
  });

  test("a stamp the database still refuses at drain is counted unsettled, and the next run recovers its episode", async () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const stores = seatStoresOver(seatd);
    const world = createSeatWorld({ stores });
    const episode = await killedWhileRefused(world, seatd);
    expect(await world.seats.drain({ deadlineMs: 15_000 })).toEqual({ unsettled: 1 });
    expect(world.stampOf(episode)).toBeUndefined();

    acceptJournalInserts(seatd);
    const next = createSeatWorld({ stores });
    expect(next.seats.recoverOpenEpisodes({ isPreviousRunGraceful: false })).toBe(1);
    expect(next.stampOf(episode)).toMatchObject({ reason: "faultTruncated" });
    expect(next.journal.lines().map((line) => [line.kind, line.episode])).toEqual([
      ["episode_labels_stamped", episode],
      ["episode_terminated", episode],
    ]);
  });
});

describe("the seat service over seatd.db, when the disk refuses a spawn's labels line", () => {
  test("a labeled spawn whose labels line the database refuses opens no episode and fails as a launch", async () => {
    using seatd = openSeatdDatabase({ path: ":memory:" });
    const world = createSeatWorld({ stores: seatStoresOver(seatd) });
    refuseJournalInserts(seatd);
    const spawned = await world.seats.spawn(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    if (spawned.ok) {
      throw new Error("the spawn succeeded over a database that refuses its labels line");
    }
    expect(spawned.error.kind).toBe("launchFailed");
    expect(seatd.database.inTransaction).toBe(false);
    expect(world.episodes.hasLabel("ep-1")).toBe(false);
    expect(world.episodes.listOpen()).toEqual([]);
    acceptJournalInserts(seatd);
    expect(world.journalKinds()).toEqual([]);
  });
});

/** The seat service over `seatd.db` on disk at `path`, and the daemon's connection to it. */
function worldOnDisk(path: string): { readonly seatd: DaemonConnection; readonly world: SeatWorld } {
  const seatd = openDaemonConnection(path, cleanup);
  return { seatd, world: createSeatWorld({ stores: seatStoresOver(seatd) }) };
}

describe("the seat service over seatd.db on disk, while another process holds its write lock", () => {
  test("a stamp the lock refuses stays pending, lands at drain once the lock is free, and a restart reads it", async () => {
    const path = newSeatdFile(cleanup);
    const { seatd, world } = worldOnDisk(path);
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const { episode } = seat;
    if (episode === undefined) {
      throw new Error("the spawn opened no episode");
    }

    {
      using _locked = holdWriteLock(path);
      const watched = world.watch(seat.seat);
      await world.seats.kill(seat.seat);
      await until(() => exitsHeard(watched).length === 1);
      expect(seatd.database.inTransaction).toBe(false);
      expect(world.stampOf(episode)).toBeUndefined();
    }

    expect(await world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS })).toEqual({ unsettled: 0 });
    expect(world.stampOf(episode)).toMatchObject({ reason: "killed" });
    using next = openSeatdDatabase({ path });
    const run = createDaemonRunRepositorySqlite({ database: next.database }).start(
      world.clock.now(),
      READER_PID,
    );
    const reread = createEpisodeRepositorySqlite({ database: next.database, daemonRun: () => run }).get(
      episode,
    );
    expect(reread?.terminal).toMatchObject({ reason: "killed" });
  });
});
