import { expect, test } from "bun:test";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createSeatWorld, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { DRAIN_DEADLINE_MS } from "./_seats-fixtures.ts";

/*
 * A seat whose leader is the daemon itself, as `exec seatd-daemon` in a held seat makes it, over the real seat service
 * wired as the daemon root wires it (`_seat-world.ts`). The daemon ends every other seat it is asked to, and never this
 * one: the kill would be its own, and every other seat would lose the daemon that serves it.
 */

/** The pid of the world's first process, which is the daemon's own here. */
const DAEMON_PID = 4000;
const OWN = "daemon-seat";

/** A world whose first seat runs the daemon. */
async function worldOfOwnSeat(): Promise<{
  readonly world: SeatWorld;
  readonly own: SpawnedSeat;
  readonly episode: EpisodeId;
}> {
  const world = createSeatWorld({ isCapping: true, daemonPid: DAEMON_PID });
  const own = await world.spawned(spawnRequest(OWN));
  if (own.pid !== DAEMON_PID || own.episode === undefined) {
    throw new Error("the world's first seat is not the daemon's");
  }
  return { world, own, episode: own.episode };
}

test("a kill of the seat the daemon leads is refused: it is sent no signal, its scope is not stopped, and it stays live", async () => {
  const { world, own, episode } = await worldOfOwnSeat();

  expect(await world.seats.kill(own.seat)).toEqual({
    ok: false,
    error: { kind: "seatRunsDaemon", seat: own.seat },
  });
  expect(await world.seats.killEpisode(episode)).toEqual({ isStopped: false, exit: undefined });

  expect(world.processOf(own).signals).toEqual([]);
  expect(world.scopes.stops).toEqual([]);
  expect(world.seats.isAlive(own.seat)).toBe(true);
  expect(world.isTokenLive(own.token)).toBe(true);
});

test("a drain that ends the seats ends the others, stamps the daemon's own for the shutdown, and does not wait for it", async () => {
  const { world, own } = await worldOfOwnSeat();
  const other = await world.spawned(spawnRequest("other"));

  const drained = world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS, shouldEndSeats: true });
  await until(() => world.scopes.stops.length > 0);
  world.processOf(other).exit({ code: undefined, signal: "SIGHUP" });

  // The world's clock stands still, so a drain that waited for the daemon's own seat would never answer.
  expect(await drained).toEqual({ unsettled: 0 });
  expect(world.processOf(own).signals).toEqual([]);
  expect(world.stampOf(own.episode)?.reason).toBe("daemonShutdown");
  expect(world.stampOf(other.episode)?.reason).toBe("daemonShutdown");
});
