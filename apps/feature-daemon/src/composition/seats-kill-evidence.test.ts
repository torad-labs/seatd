import { describe, expect, test } from "bun:test";
import { readListResult, type SeatRow } from "@seatd/protocol/verb-results-roster";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { runList } from "#features/seats/seat-list.handler.ts";
import { NO_CAP_HELD } from "#features/seats/seat-scopes.memory.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { SEAT, started } from "./_pipe-seat-world.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import { runStopRetries, STOP_ATTEMPT_LIMIT, STOP_RETRY_DELAY_MS } from "./_seats-fixtures.ts";

/*
 * What a kill of a scoped pipe seat may send and say (32-pipe-seats.md). The seat's process is known only by a pid, so
 * its stop and the retries of it belong to its scope: no signal goes to the pid. And a roster says only what a
 * process reported: a scope that never stopped is no exit, so the row shows none. The host is in memory, its scope
 * stops made to fail; nothing is signalled.
 *
 * A Stop by episode is exact only where the containment keeps the grouping. Where a process can leave its scope, as on
 * a host that groups by placement variable, a stopped scope proves nothing of what left it, so the Stop is refused
 * before anything is dispatched, while a Stop by name, which claims no such proof, goes on.
 */

/** The `list` verb's row for the one seat, as a client reads it. */
async function publicRowOf(world: SeatWorld): Promise<SeatRow | undefined> {
  const reply = await runList({
    features: {
      seats: world.seats,
      status: {
        listedActivitiesOf: (names: readonly SeatName[]) =>
          Promise.resolve(names.map(() => ({ reported: "unknown" as const, assessed: undefined }))),
      },
    },
    principal: { kind: "host" },
  });
  if (reply.kind !== "reply") {
    throw new Error("list did not reply");
  }
  const read = readListResult(reply.result);
  if (!read.ok) {
    throw new Error("the list reply did not read");
  }
  return read.value.seats.find((row) => row.seat === SEAT);
}

test("a failed stop of a scoped pipe seat is retried through its scope, and no signal goes to its pid", async () => {
  const world = createSeatWorld({ isCapping: true });
  const { scope } = await started(world);
  world.scopes.failNextStops(1);

  expect(await world.seats.kill(SEAT)).toEqual({ ok: true, value: undefined });
  world.clock.advance(STOP_RETRY_DELAY_MS);
  await until(() => world.scopes.stops.length === 2);

  expect(world.scopes.stops).toEqual([scope, scope]);
  expect(world.pids.signals).toEqual([]);
});

test("a scope that never stops leaves no exit to show: the seat's exit and its roster row claim no code or signal", async () => {
  const world = createSeatWorld({ isCapping: true });
  await started(world);
  const watched = world.watch(SEAT);
  world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);

  await world.seats.kill(SEAT);
  await runStopRetries(world, STOP_ATTEMPT_LIMIT);
  await until(() => exitsHeard(watched).length === 1);

  expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
  expect(world.pids.signals).toEqual([]);
  expect(world.seats.summary(SEAT)?.exit).toEqual(UNOBSERVED_EXIT);
  const row = await publicRowOf(world);
  expect(row).toMatchObject({ seat: SEAT, exitCode: undefined, signal: undefined });
});

test("a Stop by episode on a containment whose processes can leave is refused before any dispatch, and a Stop by name still ends the seat", async () => {
  const world = createSeatWorld({ isCapping: true, capabilities: NO_CAP_HELD });
  const child = seatNamed("child");
  const spawned = await world.spawned(spawnRequest("child", { episodeLabel: "ep-1" }));
  const { episode } = spawned;
  if (episode === undefined) {
    throw new Error("the spawned child has no episode");
  }

  expect((await world.seats.killEpisode(episode)).isStopped).toBe(false);

  expect(world.scopes.stops).toEqual([]);
  expect(world.processOf(spawned).signals).toEqual([]);
  expect(world.seats.liveEpisode(child)?.episode).toBe(episode);

  expect(await world.seats.kill(child)).toEqual({ ok: true, value: undefined });
  expect(world.scopes.stops).toHaveLength(1);
  world.processOf(spawned).exit({ code: undefined, signal: "SIGHUP" });
  await until(() => !world.seats.isAlive(child));
});

describe("the retries of a scope stop that keeps failing", () => {
  test("send no signal to a process whose exact handle is not bound, where a signal would be queued for later", async () => {
    const world = createSeatWorld({ isCapping: true });
    const child = seatNamed("child");
    const spawned = await world.spawned(spawnRequest("child"));
    const held = world.processOf(spawned);
    held.stopExact = (): Promise<boolean> => Promise.resolve(false);
    world.scopes.failNextStops(1);

    await world.seats.kill(child);
    await runStopRetries(world, 2);

    expect(world.scopes.stops).toHaveLength(2);
    expect(held.signals).toEqual([]);
  });

  test("still back the stop up with a signal to a process one is bound to, as a Stop by name always did", async () => {
    const world = createSeatWorld({ isCapping: true });
    const spawned = await world.spawned(spawnRequest("child"));
    world.scopes.failNextStops(1);

    await world.seats.kill(seatNamed("child"));

    expect(world.processOf(spawned).signals).toEqual(["SIGKILL"]);
  });
});
