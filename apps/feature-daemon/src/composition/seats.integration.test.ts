import { describe, expect, test } from "bun:test";
import { createDaemonRunRepositorySqlite } from "#adapters/sqlite/daemon-run.sqlite.ts";
import { createEpisodeRepositorySqlite } from "#adapters/sqlite/episode.sqlite.ts";
import { createJournalRepositorySqlite } from "#adapters/sqlite/journal.sqlite.ts";
import { createSeatStorageSqlite } from "#adapters/sqlite/seat-storage.sqlite.ts";
import { openSeatdDatabase, type SeatdDatabase } from "#adapters/sqlite/seatd-database.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  type SeatWorldStores,
  spawnRequest,
  until,
} from "./_seat-world.ts";

/*
 * The seat service over `seatd.db`, the stores the daemon root builds in production: the episodes and
 * the journal on one SQLite connection, sharing its transaction. The disk's failure is
 * SQLite's own: a trigger makes the database refuse every journal insert, as a full or broken disk
 * refuses a write, so the stamp's UPDATE that ran before it is undone by the real rollback.
 */

/** The pid the daemon run each world's stores record is started with. */
const DAEMON_PID = 4242;

/** One run's stores over the database, as the root builds them, each run recording its own row. */
function sqliteStores(seatd: SeatdDatabase): (clock: Pick<Clock, "now">) => SeatWorldStores {
  return (clock: Pick<Clock, "now">): SeatWorldStores => {
    const run = createDaemonRunRepositorySqlite({ database: seatd.database }).start(clock.now(), DAEMON_PID);
    return {
      episodes: createEpisodeRepositorySqlite({ database: seatd.database, daemonRun: () => run }),
      journal: createJournalRepositorySqlite({ database: seatd.database, now: () => clock.now() }),
      storage: createSeatStorageSqlite({ database: seatd.database }),
    };
  };
}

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
    const world = createSeatWorld({ stores: sqliteStores(seatd) });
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
    const stores = sqliteStores(seatd);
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
    const world = createSeatWorld({ stores: sqliteStores(seatd) });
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
