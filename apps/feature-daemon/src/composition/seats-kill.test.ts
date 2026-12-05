import { describe, expect, test } from "bun:test";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { StoredEpisode } from "#features/seats/episode.repository.ts";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { createSeatStorageMemory } from "#features/seats/seat-storage.memory.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import type { ManualClock } from "#kernel/manual-clock.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  createSeatWorld,
  exitReportsHeard,
  exitsHeard,
  type SeatWorldStores,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import { KILL_EXIT, scopeOf } from "./_seats-fixtures.ts";

/*
 * Killing a seat, over the real seat service wired as the daemon root wires it (`_seat-world.ts`): the
 * signal, the scope stop, the stamp and the exit each kill ends in, and the kill that names an episode
 * label and takes it only when it is the live seat's own.
 */

/** The answer to a kill or a write for a seat the service does not have. */
interface SeatGone {
  readonly ok: false;
  readonly error: { readonly kind: "seatGone"; readonly seat: SeatName };
}

function goneSeat(raw: string): SeatGone {
  return { ok: false, error: { kind: "seatGone", seat: seatNamed(raw) } };
}

/** The memory disk, whose episode reads throw while `isUnreadable` is set, as a disk that went away. */
function unreadableEpisodeStores(clock: ManualClock, disk: { isUnreadable: boolean }): SeatWorldStores {
  const episodes = createEpisodeRepositoryMemory();
  const journal = createJournalRepositoryMemory({ now: () => clock.now() });
  return {
    episodes: {
      ...episodes,
      get: (id: EpisodeId): StoredEpisode | undefined => {
        if (disk.isUnreadable) {
          throw new Error("disk I/O error");
        }
        return episodes.get(id);
      },
    },
    journal,
    storage: createSeatStorageMemory({ covers: [episodes, journal] }),
  };
}

describe("kill", () => {
  test("of a scopeless seat sends SIGKILL, revokes its token, stamps it killed, publishes the kill's exit and reaps it", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    expect(await world.seats.kill(seat.seat)).toEqual({ ok: true, value: undefined });
    expect(world.processOf(seat).signals).toEqual(["SIGKILL"]);
    expect(world.isTokenLive(seat.token)).toBe(false);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.screens.readFrame(seat.seat).ok).toBe(false);
    expect(world.seats.list()).toEqual([]);
  });

  test("of a scoped seat stops the scope and settles when the process exits", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    await world.seats.kill(seat.seat);
    expect<readonly unknown[]>(world.scopes.stops).toEqual([world.processOf(seat).spec.scope?.scope]);
    expect(exitsHeard(watched)).toEqual([]);
    world.processOf(seat).exit({ code: undefined, signal: "SIGHUP" });
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([{ code: undefined, signal: "SIGHUP" }]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.seats.list()).toEqual([]);
  });

  test("of an unknown seat reports it gone", async () => {
    const world = createSeatWorld();
    expect(await world.seats.kill(seatNamed("eli-9"))).toEqual({
      ok: false,
      error: { kind: "seatGone", seat: seatNamed("eli-9") },
    });
  });
});

describe("kill of a scoped seat that lost its disk or its leader", () => {
  test("of a scoped seat reports the killed stamp in its exit when the episodes can no longer be read by the time its scope empties", async () => {
    const disk = { isUnreadable: false };
    const world = createSeatWorld({
      isCapping: true,
      stores: (clock: ManualClock): SeatWorldStores => unreadableEpisodeStores(clock, disk),
    });
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    await world.seats.kill(seat.seat);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    disk.isUnreadable = true;
    world.processOf(seat).exit({ code: undefined, signal: "SIGKILL" });
    await until(() => exitsHeard(watched).length === 1);
    expect(exitReportsHeard(watched)).toEqual([
      { ...KILL_EXIT, end: "killed", pid: seat.pid, labels: { episodeLabel: "ep-1" } },
    ]);
  });

  test("of a scoped seat whose leader left its scope is settled when its name is spawned again", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    world.scopes.loseLeader(scopeOf(world, seat));
    // The scope stop answers, and no exit ever comes for the leader.
    await world.seats.kill(seat.seat);
    expect(exitsHeard(watched)).toEqual([]);
    const again = await world.spawned(spawnRequest("eli-1"));
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.screens.readFrame(again.seat).ok).toBe(true);
    expect(world.seats.list().map((summary) => summary.pid)).toEqual([again.pid]);
  });

  test("of a scoped seat whose leader left its scope frees its slot for a spawn at the ceiling", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    const ghost = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(ghost.seat);
    const other = await world.spawned(spawnRequest("eli-2"));
    world.scopes.loseLeader(scopeOf(world, ghost));
    await world.seats.kill(ghost.seat);
    const third = await world.spawned(spawnRequest("eli-3"));
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.seats.list().map((summary) => summary.pid)).toEqual([other.pid, third.pid]);
  });
});

describe("kill under an episode label", () => {
  test("naming the seat's own label kills it as the plain kill does", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    expect(await world.seats.kill(seat.seat, "ep-1")).toEqual({ ok: true, value: undefined });
    expect(world.processOf(seat).signals).toEqual(["SIGKILL"]);
    expect(world.isTokenLive(seat.token)).toBe(false);
    await until(() => exitsHeard(watched).length === 1);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.seats.list()).toEqual([]);
  });

  test("naming another label answers the seat gone and leaves it running, whatever the label's likeness to its own", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const otherLabels = ["ep-2", "ep-10", "ep-", "EP-1"];
    const answers = await Promise.all(otherLabels.map((other) => world.seats.kill(seat.seat, other)));
    expect(answers).toEqual(otherLabels.map(() => goneSeat("eli-1")));
    expect(world.processOf(seat).signals).toEqual([]);
    expect(world.processOf(seat).hasExited).toBe(false);
    expect(world.isTokenLive(seat.token)).toBe(true);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    expect(world.seats.isAlive(seat.seat)).toBe(true);
  });

  test("naming a label for a seat spawned with none answers the seat gone and leaves it running", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    expect(await world.seats.kill(seat.seat, "ep-1")).toEqual(goneSeat("eli-1"));
    expect(world.processOf(seat).signals).toEqual([]);
    expect(world.seats.isAlive(seat.seat)).toBe(true);
  });
});

describe("kill under the label of another generation", () => {
  test("naming the label of a generation that ended answers the seat gone, and the seat spawned again under a new label lives", async () => {
    const world = createSeatWorld();
    const first = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(first.seat);
    world.processOf(first).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    const second = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-2" }));
    expect(await world.seats.kill(second.seat, "ep-1")).toEqual(goneSeat("eli-1"));
    expect(world.processOf(second).signals).toEqual([]);
    expect(world.seats.isAlive(second.seat)).toBe(true);
    expect(world.seats.list().map((summary) => summary.episodeLabel)).toEqual(["ep-2"]);
    expect(await world.seats.kill(second.seat, "ep-2")).toEqual({ ok: true, value: undefined });
    expect(world.processOf(second).signals).toEqual(["SIGKILL"]);
  });

  test("naming another label answers a seat already being killed gone, where its own label still answers ok", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    await world.seats.kill(seat.seat);
    // The process has not exited, so the seat is still being killed, and the plain kill answers ok.
    expect(await world.seats.kill(seat.seat, "ep-2")).toEqual(goneSeat("eli-1"));
    expect(await world.seats.kill(seat.seat, "ep-1")).toEqual({ ok: true, value: undefined });
  });
});
