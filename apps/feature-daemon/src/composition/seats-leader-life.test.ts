import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import type { SpawnedSeat } from "#features/seats/seat-service-deps.port.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import { scopeOf } from "./_seats-fixtures.ts";

/*
 * A seat's leader asked about by its life, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`), on a memory host where each process the launcher starts is a life of its pid. The leader ends
 * and its exit is never heard, as when the holder that held it is lost; the host then gives its pid to a new process,
 * which reads as a launch still entering the seat's scope, as a fork of the process that started the leader does. The
 * seat's leader is the life that ended, so the new process is never taken for it.
 */

/** A seat at a ceiling of one, and the memory host its processes run on. */
interface Ceiling {
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly seat: SpawnedSeat;
}

async function seatAtCeiling(): Promise<Ceiling> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ isCapping: true, maxSeats: 1, lives });
  const seat = await world.spawned(spawnRequest("eli-1"));
  return { world, lives, seat };
}

/** The seat's leader ends unheard, and the host gives its pid to a new process, still entering the seat's scope. */
function leaderReplacedUnheard(ceiling: Ceiling): void {
  const { world, lives, seat } = ceiling;
  world.processOf(seat).loseReports();
  lives.end(seat.pid);
  lives.run(seat.pid);
  world.scopes.holdLeaderEntering(scopeOf(world, seat));
}

describe("a seat whose leader ended unheard and whose pid another process now has", () => {
  test("is ended where a spawn would be refused, with no exit claimed", async () => {
    const ceiling = await seatAtCeiling();
    const { world, seat } = ceiling;
    const watched = world.watch(seat.seat);
    leaderReplacedUnheard(ceiling);

    await world.seats.spawn(spawnRequest("eli-2"));
    await until(() => exitsHeard(watched).length === 1);

    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.seats.isAlive(seatNamed("eli-1"))).toBe(false);
    expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
  });

  test("answers a kill, and is then ended where a spawn would be refused", async () => {
    const ceiling = await seatAtCeiling();
    const { world, seat } = ceiling;
    const watched = world.watch(seat.seat);
    leaderReplacedUnheard(ceiling);

    expect(await world.seats.kill(seat.seat)).toEqual({ ok: true, value: undefined });
    const next = await world.spawned(spawnRequest("eli-2"));

    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.seats.list().map((row) => row.pid)).toEqual([next.pid]);
  });
});

describe("a seat whose leader's life is not proven ended", () => {
  test("while it runs, still entering its scope, is kept where a spawn is refused", async () => {
    const { world, seat } = await seatAtCeiling();
    world.scopes.holdLeaderEntering(scopeOf(world, seat));

    const refused = await world.seats.spawn(spawnRequest("eli-2"));

    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
    expect(world.seats.isAlive(seatNamed("eli-1"))).toBe(true);
  });

  test("while the host will not say whether it runs, is kept, whatever its pid reads", async () => {
    const { world, lives, seat } = await seatAtCeiling();
    lives.obscure(seat.pid);
    world.scopes.loseLeader(scopeOf(world, seat));

    const refused = await world.seats.spawn(spawnRequest("eli-2"));

    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
    expect(world.seats.isAlive(seatNamed("eli-1"))).toBe(true);
  });
});
