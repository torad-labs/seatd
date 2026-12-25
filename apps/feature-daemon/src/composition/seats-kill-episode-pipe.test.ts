import { describe, expect, test } from "bun:test";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { CALLER_PID, lookOnce, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";

/*
 * A Stop of a pipe seat's child by its episode (32-pipe-seats.md). A child in a scope is stopped through its scope,
 * which is bound to it, and one its scope finds no unit for while it still runs is ended by its own life: the Stop is
 * true only when one of the two ended it, and is answered at the child's end. The Stop of a child in no scope is
 * refused before anything is dispatched.
 * The host here is in memory, its scopes and pids made to answer as a failing host does; no real process is signalled.
 */

const OTHER_SEAT = seatNamed("desk-2");
const OTHER_PID = 7200;
const SCOPE_STOP_RETRY_MS = 2000;

function episodeOf(spawned: { readonly episode: EpisodeId | undefined }): EpisodeId {
  if (spawned.episode === undefined) {
    throw new Error("the pipe seat opened no episode");
  }
  return spawned.episode;
}

/** A pipe seat started in no scope, its pid running and matching the one the seat began with. */
async function startedWithoutScope(world: SeatWorld): Promise<EpisodeId> {
  const launch = world.seats.pipes.launch();
  const spawning = world.seats.spawn(spawnRequest(SEAT), { external: launch.external });
  const { token } = await launch.planned;
  world.pids.run(CALLER_PID);
  world.seats.pipes.report(SEAT, { token, event: { kind: "started", pid: CALLER_PID } });
  const answer = await spawning;
  if (!answer.ok) {
    throw new Error("the uncapped pipe seat did not come up");
  }
  return episodeOf(answer.value);
}

describe("a Stop of a pipe seat's child that runs in no scope", () => {
  test("is refused while its matching pid runs with no handle: nothing is signalled and the seat stays live", async () => {
    const world = createSeatWorld();
    const episode = await startedWithoutScope(world);

    expect((await world.seats.killEpisode(episode)).isStopped).toBe(false);

    expect(world.pids.signals).toEqual([]);
    expect(await world.pids.startOf(CALLER_PID)).toBeDefined();
    expect(world.seats.isAlive(SEAT)).toBe(true);
    world.clock.advance(SCOPE_STOP_RETRY_MS);
    await lookOnce(world);
    expect((await world.seats.killEpisode(episode)).isStopped).toBe(false);

    expect(world.pids.signals).toEqual([]);
    expect(world.seats.isAlive(SEAT)).toBe(true);
  });
});

describe("a Stop of a pipe seat's child that runs in a scope", () => {
  test("is true once its scope was stopped, and stops that scope only, never another seat's", async () => {
    const world = createSeatWorld({ isCapping: true });
    const target = await started(world);
    const other = await started(world, { seat: OTHER_SEAT, pid: OTHER_PID });

    expect((await world.seats.killEpisode(episodeOf(target.spawned))).isStopped).toBe(true);

    expect(world.scopes.stops).toEqual([target.scope]);
    expect(world.scopes.running).toEqual([other.scope]);
    expect(world.seats.isAlive(OTHER_SEAT)).toBe(true);
    expect(world.pids.signals).toEqual([]);
    expect((await world.seats.killEpisode(episodeOf(target.spawned))).isStopped).toBe(false);
    expect(world.scopes.stops).toEqual([target.scope]);
    expect(world.seats.isAlive(OTHER_SEAT)).toBe(true);
  });

  test("is false when its scope reports failed", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { spawned } = await started(world);
    world.scopes.stop = (): Promise<ScopeStopOutcome> => Promise.resolve("failed");

    expect((await world.seats.killEpisode(episodeOf(spawned))).isStopped).toBe(false);
  });

  test("whose scope reports no unit while its child still runs hangs up on the child itself and is true at its exit", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { spawned } = await started(world);
    world.scopes.stop = (): Promise<ScopeStopOutcome> => Promise.resolve("gone");

    const stopping = world.seats.killEpisode(episodeOf(spawned));
    await lookOnce(world);

    expect(world.pids.signals).toEqual([{ pid: CALLER_PID, signal: "SIGHUP" }]);
    await lookOnce(world);

    expect((await stopping).isStopped).toBe(true);
    expect(world.seats.isAlive(SEAT)).toBe(false);
  });

  test("whose scope reports no unit is false when its child ended on its own before it could be hung up on", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { spawned } = await started(world);
    world.scopes.stop = (): Promise<ScopeStopOutcome> => {
      world.pids.end(CALLER_PID);
      return Promise.resolve("gone");
    };

    const stopping = world.seats.killEpisode(episodeOf(spawned));
    await lookOnce(world);

    expect((await stopping).isStopped).toBe(false);
    expect(world.pids.signals).toEqual([]);
    expect(world.seats.isAlive(SEAT)).toBe(false);
  });
});
