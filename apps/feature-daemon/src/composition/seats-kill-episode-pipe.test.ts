import { describe, expect, test } from "bun:test";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { CALLER_PID, lookOnce, SEAT, started } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";

/*
 * A Stop of a pipe seat's child by its episode (32-pipe-seats.md). A child in a scope is stopped through its scope,
 * which is bound to it: the Stop is true only when the scope reports `stopped`, and a scope that finds no unit while
 * the child still runs in it is answered at the child's end. A child in no scope is held only by
 * its pid, to which no signal can be bound when it is sent, so its Stop is refused before anything is dispatched.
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
  const spawning = world.seats.spawn(spawnRequest(SEAT), launch.external);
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
  });

  test("stays refused when asked again later, and is never retried on its own", async () => {
    const world = createSeatWorld();
    const episode = await startedWithoutScope(world);
    expect((await world.seats.killEpisode(episode)).isStopped).toBe(false);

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
  });

  test("is false once the episode is no longer the live one, and stops nothing more", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { spawned } = await started(world);
    const episode = episodeOf(spawned);
    expect((await world.seats.killEpisode(episode)).isStopped).toBe(true);

    expect((await world.seats.killEpisode(episode)).isStopped).toBe(false);
    expect(world.scopes.stops).toHaveLength(1);
  });

  test("is false when its scope reports failed", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { spawned } = await started(world);
    world.scopes.stop = (): Promise<ScopeStopOutcome> => Promise.resolve("failed");

    expect((await world.seats.killEpisode(episodeOf(spawned))).isStopped).toBe(false);
  });

  test("whose scope reports no unit while its child still runs there sends the child SIGKILL and is false at its exit", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { spawned, scope } = await started(world);
    world.scopes.stop = (): Promise<ScopeStopOutcome> => Promise.resolve("gone");

    const stopping = world.seats.killEpisode(episodeOf(spawned));
    await lookOnce(world);
    expect(world.pids.signals).toEqual([{ pid: CALLER_PID, signal: "SIGKILL" }]);
    // The child ends, and with it its place in the scope.
    world.pids.end(CALLER_PID);
    world.scopes.loseLeader(scope);
    await lookOnce(world);

    expect((await stopping).isStopped).toBe(false);
    expect(world.seats.isAlive(SEAT)).toBe(false);
  });
});
