import { describe, expect, test } from "bun:test";
import type { MemoryObserver } from "#features/events/seat-observer.memory.ts";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import {
  createSeatWorld,
  exitReportsHeard,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import {
  DRAIN_DEADLINE_MS,
  episodeId,
  episodeOf,
  KILL_EXIT,
  STAMP_RETRY_DELAY_MS,
  STOP_RETRY_DELAY_MS,
  scopeOf,
} from "./_seats-fixtures.ts";

/*
 * Who stamps how an episode ended, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`): a connection lost to an episode's owner, a leader that vanished from its scope,
 * and the terminal stamp a refusing disk could not take, which waits to be written.
 */

/** An episode row no seat ever opened. */
const UNKNOWN_EPISODE_ROW = 99;

/** A labeled seat that was killed while the journal refused appends, and what heard its exit. */
interface KilledSeat {
  readonly seat: SpawnedSeat;
  readonly watched: MemoryObserver;
}

/** A labeled seat killed while the journal refuses, so its `killed` stamp could not be written. */
async function killedWhileDiskRefuses(world: SeatWorld, raw: string, label: string): Promise<KilledSeat> {
  const seat = await world.spawned(spawnRequest(raw, { episodeLabel: label }));
  const watched = world.watch(seat.seat);
  world.journal.isRefusingAppends = true;
  await world.seats.kill(seat.seat);
  await until(() => exitsHeard(watched).length === 1);
  return { seat, watched };
}

describe("ownership lost", () => {
  test("stamps the named generation faultTruncated with no cause, journaling only the termination", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    expect(world.seats.stampOwnershipLost(episodeOf(seat))).toBe(true);
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "faultTruncated", cause: undefined });
    expect(world.journalKinds()).toEqual(["episode_labels_stamped", "episode_terminated"]);
  });

  test("loses to a kill that stamped first", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    expect(await world.seats.kill(seat.seat)).toEqual({ ok: true, value: undefined });
    expect(world.seats.stampOwnershipLost(episodeOf(seat))).toBe(false);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });

  test("of an unknown episode stamps nothing", () => {
    const world = createSeatWorld();
    expect(world.seats.stampOwnershipLost(episodeId(UNKNOWN_EPISODE_ROW))).toBe(false);
    expect(world.journalKinds()).toEqual([]);
  });
});

describe("a vanished leader", () => {
  test("is found when its name is spawned again, stamped as a truncation, and frees the name", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    world.scopes.loseLeader(scopeOf(world, seat));
    const again = await world.spawned(spawnRequest("eli-1"));
    expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.seats.list().map((summary) => summary.pid)).toEqual([again.pid]);
  });
});

describe("a terminal stamp whose write failed", () => {
  test("written, keeps its end when a later stamp of the episode cannot be written: drain's shutdown stamp of a signaled seat whose scope is still stopping changes neither the exit nor the disk", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    world.scopes.failNextStops(1);
    world.processOf(seat).exit({ code: undefined, signal: "SIGSEGV" });
    await until(() => world.scopes.stops.length === 1);
    expect(world.stampOf(seat.episode)?.reason).toBe("signaled");
    // The disk now undoes every transaction, so drain's shutdown stamp could not be written.
    world.journal.isRefusingAppends = true;
    const drained = world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS });
    world.clock.advance(STOP_RETRY_DELAY_MS);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitReportsHeard(watched)).toEqual([
      {
        code: undefined,
        signal: "SIGSEGV",
        end: "signaled",
        pid: seat.pid,
        labels: { episodeLabel: "ep-1" },
      },
    ]);
    expect(await drained).toEqual({ unsettled: 0 });
    world.journal.isRefusingAppends = false;
    world.clock.advance(STAMP_RETRY_DELAY_MS);
    expect(world.stampOf(seat.episode)?.reason).toBe("signaled");
    expect(world.journalKinds()).toEqual(["episode_labels_stamped", "episode_terminated"]);
  });

  test("never holds the teardown: the child is reaped, its token revoked and its name freed, while the episode stays open on disk", async () => {
    const world = createSeatWorld();
    const { seat, watched } = await killedWhileDiskRefuses(world, "eli-1", "ep-1");
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.isTokenLive(seat.token)).toBe(false);
    expect(world.seats.list()).toEqual([]);
    expect(world.seats.liveCount()).toBe(0);
    // The transaction was undone whole: neither the stamp nor its journal line is on disk, only the
    // labels stamped at spawn, before the disk began refusing.
    expect(world.stampOf(seat.episode)).toBeUndefined();
    expect(world.journalKinds()).toEqual(["episode_labels_stamped"]);
    expect(world.logger.errors()).toEqual(["episode terminal stamp failed; it waits to be written"]);
    await world.spawned(spawnRequest("eli-1"));
  });
});

describe("a terminal stamp whose write failed, then taken by the disk", () => {
  test("is the end its exit reports, though the disk has not taken it", async () => {
    const world = createSeatWorld();
    const { seat, watched } = await killedWhileDiskRefuses(world, "eli-1", "ep-1");
    expect(exitReportsHeard(watched)).toEqual([
      { ...KILL_EXIT, end: "killed", pid: seat.pid, labels: { episodeLabel: "ep-1" } },
    ]);
  });

  test("is written before the next stamp once the disk takes it, and the first decided stamp wins", async () => {
    const world = createSeatWorld();
    const { seat } = await killedWhileDiskRefuses(world, "eli-1", "ep-1");
    // The connection that spawned it is lost while the killed stamp waits: it loses to the kill.
    expect(world.seats.stampOwnershipLost(episodeOf(seat))).toBe(false);
    world.journal.isRefusingAppends = false;
    const next = await world.spawned(spawnRequest("eli-2"));
    await world.seats.kill(next.seat);
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "killed" });
    expect(world.stampOf(next.episode)).toMatchObject({ reason: "killed" });
    expect(world.journal.lines().map((line) => [line.kind, line.episode])).toEqual([
      ["episode_labels_stamped", seat.episode],
      ["episode_terminated", seat.episode],
      ["episode_terminated", next.episode],
    ]);
  });

  test("is written again on the clock", async () => {
    const world = createSeatWorld();
    const { seat } = await killedWhileDiskRefuses(world, "eli-1", "ep-1");
    world.clock.advance(STAMP_RETRY_DELAY_MS);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    world.journal.isRefusingAppends = false;
    world.clock.advance(STAMP_RETRY_DELAY_MS - 1);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    world.clock.advance(1);
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "killed" });
    expect(world.journalKinds()).toEqual(["episode_labels_stamped", "episode_terminated"]);
  });
});

describe("a terminal stamp whose write failed, at its label and at drain", () => {
  test("keeps its label taken until it is written, and a spawn of that label writes it first", async () => {
    const world = createSeatWorld();
    const { seat } = await killedWhileDiskRefuses(world, "eli-1", "ep-1");
    expect(await world.seats.spawn(spawnRequest("eli-2", { episodeLabel: "ep-1" }))).toEqual({
      ok: false,
      error: { kind: "labelTaken", label: "ep-1" },
    });
    world.journal.isRefusingAppends = false;
    const again = await world.spawned(spawnRequest("eli-2", { episodeLabel: "ep-1" }));
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "killed" });
    expect(world.seats.liveEpisode(again.seat)?.label).toBe("ep-1");
  });

  test("counts as unsettled at drain, so the daemon withholds the graceful marker, and the next start recovers its episode", async () => {
    const world = createSeatWorld();
    const { seat } = await killedWhileDiskRefuses(world, "eli-1", "ep-1");
    expect(await world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS })).toEqual({ unsettled: 1 });
    expect(world.stampOf(seat.episode)).toBeUndefined();
    // The next run, over the same disk: the previous one did not end gracefully.
    world.journal.isRefusingAppends = false;
    const next = createSeatWorld({ stores: () => world.stores });
    expect(next.seats.recoverOpenEpisodes({ isPreviousRunGraceful: false })).toBe(1);
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "faultTruncated" });
  });

  test("is written once more at drain, which then counts it settled", async () => {
    const world = createSeatWorld();
    const { seat } = await killedWhileDiskRefuses(world, "eli-1", "ep-1");
    world.journal.isRefusingAppends = false;
    expect(await world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS })).toEqual({ unsettled: 0 });
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "killed" });
  });
});

describe("a terminal stamp whose write failed, for a spawn or a lost connection", () => {
  test("of a spawn whose bookkeeping failed still stops the child and revokes its token, and its spawnFailed stamp wins once written", async () => {
    const world = createSeatWorld({ isCapping: true });
    const watched = world.watch(seatNamed("eli-1"));
    world.engines.failNextCreate("no screen");
    world.journal.isRefusingAppends = true;
    // Unlabeled, so the episode opens with no journal line and the screen is what fails: a labeled
    // spawn's open journals its labels, which the refusing disk would fail first.
    const failed = await world.seats.spawn(spawnRequest("eli-1"));
    expect(failed).toEqual({ ok: false, error: { kind: "launchFailed", reason: "no screen" } });
    const [attempt] = world.launcher.processes;
    expect(world.isTokenLive(attempt?.spec.env.TORAD_SEAT_TOKEN ?? "")).toBe(false);
    await until(() => world.scopes.stops.length === 1);
    attempt?.exit({ code: undefined, signal: "SIGKILL" });
    await until(() => world.seats.list().length === 0);
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.stampOf(episodeId(1))).toBeUndefined();
    world.journal.isRefusingAppends = false;
    expect(await world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS })).toEqual({ unsettled: 0 });
    expect(world.stampOf(episodeId(1))).toMatchObject({ reason: "spawnFailed", cause: "no screen" });
    expect(world.journalKinds()).toEqual(["episode_terminated", "episode_truncation_cause"]);
  });

  test("of a lost connection has won, and a kill after it loses", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    world.journal.isRefusingAppends = true;
    expect(world.seats.stampOwnershipLost(episodeOf(seat))).toBe(true);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    world.journal.isRefusingAppends = false;
    await world.seats.kill(seat.seat);
    // The exit reports the stamp that won, never the kill that came after it.
    expect(exitReportsHeard(watched).map((exit) => exit.end)).toEqual(["fault_truncated"]);
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "faultTruncated", cause: undefined });
    expect(world.journalKinds()).toEqual(["episode_labels_stamped", "episode_terminated"]);
  });
});
