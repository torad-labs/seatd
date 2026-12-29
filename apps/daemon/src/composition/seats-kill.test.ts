import { describe, expect, test } from "bun:test";
import type { ManualClock } from "@seatd/host/manual-clock.memory";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { StoredEpisode } from "#features/seats/episode.repository.ts";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { createSeatStorageMemory } from "#features/seats/seat-storage.memory.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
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
import { KILL_EXIT, NATURAL_EXIT, runStopRetries } from "./_seats-fixtures.ts";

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
  test("reaps a scopeless seat, but a kill for its old label cannot touch an unlabeled successor", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("lab-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    expect(await world.seats.kill(seat.seat)).toEqual({ ok: true, value: undefined });
    expect(world.processOf(seat).signals).toEqual(["SIGKILL"]);
    expect(world.isTokenLive(seat.token)).toBe(false);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.screens.readFrame(seat.seat).ok).toBe(false);
    expect(world.seats.list()).toEqual([]);
    expect(await world.seats.kill(seat.seat)).toEqual(goneSeat("lab-1"));
    expect(await world.seats.kill(seatNamed("lab-9"))).toEqual({
      ok: false,
      error: { kind: "seatGone", seat: seatNamed("lab-9") },
    });

    const successor = await world.spawned(spawnRequest("lab-1"));
    expect(await world.seats.kill(successor.seat, "ep-1")).toEqual(goneSeat("lab-1"));
    expect(world.processOf(successor).signals).toEqual([]);
    expect(world.seats.isAlive(successor.seat)).toBe(true);
  });

  test("of a scoped seat stops the scope and settles when the process exits", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("lab-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    await world.seats.kill(seat.seat);
    // The process has not exited, so the seat is still being killed, and the plain kill answers ok.
    expect(await world.seats.kill(seat.seat, "ep-2")).toEqual(goneSeat("lab-1"));
    expect(await world.seats.kill(seat.seat, "ep-1")).toEqual({ ok: true, value: undefined });
    expect<readonly unknown[]>(world.scopes.stops).toEqual([world.processOf(seat).spec.scope?.scope]);
    expect(exitsHeard(watched)).toEqual([]);
    world.processOf(seat).exit({ code: undefined, signal: "SIGHUP" });
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([{ code: undefined, signal: "SIGHUP" }]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.seats.list()).toEqual([]);
  });
});

describe("kill of a scoped seat whose program has ended and whose scope is still being stopped", () => {
  test("leaves no row behind once the scope is stopped, even of a seat kept on exit, and its end stands", async () => {
    for (const shouldRemainOnExit of [false, true]) {
      const world = createSeatWorld({ isCapping: true });
      const seat = await world.spawned(spawnRequest("lab-1", { shouldRemainOnExit }));
      world.scopes.failNextStops(1);
      world.processOf(seat).exit(NATURAL_EXIT);
      await until(() => !world.seats.isAlive(seat.seat));
      expect(await world.seats.kill(seat.seat)).toEqual({ ok: true, value: undefined });
      await runStopRetries(world, 2);
      expect(world.seats.list(), String(shouldRemainOnExit)).toEqual([]);
      expect(world.stampOf(seat.episode)?.reason).toBe("natural");
    }
  });
});

describe("kill of a scoped seat whose disk went away or whose leader's exit is never heard", () => {
  test("of a scoped seat reports the killed stamp in its exit when the episodes can no longer be read by the time its scope empties", async () => {
    const disk = { isUnreadable: false };
    const world = createSeatWorld({
      isCapping: true,
      stores: (clock: ManualClock): SeatWorldStores => unreadableEpisodeStores(clock, disk),
    });
    const seat = await world.spawned(spawnRequest("lab-1", { episodeLabel: "ep-1" }));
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

  test("of a scoped seat whose leader's exit is never heard is settled when its name is spawned again", async () => {
    const world = createSeatWorld({ isCapping: true, lives: createProcessSignalsMemory() });
    const seat = await world.spawned(spawnRequest("lab-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    // The scope's stop ends the leader and answers, and no exit ever comes for it.
    await world.seats.kill(seat.seat);
    expect(exitsHeard(watched)).toEqual([]);
    const again = await world.spawned(spawnRequest("lab-1"));
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.screens.readFrame(again.seat).ok).toBe(true);
    expect(world.seats.list().map((summary) => summary.pid)).toEqual([again.pid]);
  });

  test("of a scoped seat whose leader's exit is never heard frees its slot for a spawn at the ceiling", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2, lives: createProcessSignalsMemory() });
    const ghost = await world.spawned(spawnRequest("lab-1"));
    const watched = world.watch(ghost.seat);
    const other = await world.spawned(spawnRequest("lab-2"));
    await world.seats.kill(ghost.seat);
    const third = await world.spawned(spawnRequest("lab-3"));
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.seats.list().map((summary) => summary.pid)).toEqual([other.pid, third.pid]);
  });
});

describe("kill under the label of another generation", () => {
  test("naming the label of a generation that ended answers the seat gone, and the seat spawned again under a new label lives", async () => {
    const world = createSeatWorld();
    const first = await world.spawned(spawnRequest("lab-1", { episodeLabel: "ep-1" }));
    const otherLabels = ["ep-2", "ep-10", "ep-", "EP-1"];
    const answers = await Promise.all(otherLabels.map((other) => world.seats.kill(first.seat, other)));
    expect(answers).toEqual(otherLabels.map(() => goneSeat("lab-1")));
    expect(world.processOf(first).signals).toEqual([]);
    expect(world.processOf(first).hasExited).toBe(false);
    expect(world.isTokenLive(first.token)).toBe(true);
    expect(world.stampOf(first.episode)).toBeUndefined();
    expect(world.seats.isAlive(first.seat)).toBe(true);

    const watched = world.watch(first.seat);
    world.processOf(first).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    const second = await world.spawned(spawnRequest("lab-1", { episodeLabel: "ep-2" }));
    expect(await world.seats.kill(second.seat, "ep-1")).toEqual(goneSeat("lab-1"));
    expect(world.processOf(second).signals).toEqual([]);
    expect(world.seats.isAlive(second.seat)).toBe(true);
    expect(world.seats.list().map((summary) => summary.episodeLabel)).toEqual(["ep-2"]);
    const replacement = world.watch(second.seat);
    expect(await world.seats.kill(second.seat, "ep-2")).toEqual({ ok: true, value: undefined });
    expect(world.processOf(second).signals).toEqual(["SIGKILL"]);
    expect(world.isTokenLive(second.token)).toBe(false);
    await until(() => exitsHeard(replacement).length === 1);
    expect(world.stampOf(second.episode)?.reason).toBe("killed");
    expect(world.seats.list()).toEqual([]);
  });
});
