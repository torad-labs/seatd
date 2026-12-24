import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import type { SpawnedSeat } from "#features/seats/seat-service-deps.port.ts";
import { looks } from "./_pipe-seat-world.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import { KILL_EXIT, scopeOf } from "./_seats-fixtures.ts";
import { betweenPrograms, holdStop, NEXT_PID } from "./_switching-pipe-world.ts";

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

test("admission ends only a provably dead leader, including a zombie or a reused pid, without inventing an exit", async () => {
  for (const evidence of ["unreaped", "reused"]) {
    const ceiling = await seatAtCeiling();
    const { world, lives, seat } = ceiling;
    const watched = world.watch(seat.seat);
    if (evidence === "unreaped") {
      lives.exit(seat.pid);
    } else {
      leaderReplacedUnheard(ceiling);
    }
    await world.seats.spawn(spawnRequest("eli-2"));
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched), evidence).toEqual([UNOBSERVED_EXIT]);
    expect(world.seats.isAlive(seatNamed("eli-1")), evidence).toBe(false);
    expect(world.stampOf(seat.episode)?.reason, evidence).toBe("faultTruncated");
  }
});
test("answers a kill while the holder that has not reaped it takes the kill and never answers", async () => {
  const { world, lives, seat } = await seatAtCeiling();
  const scope = scopeOf(world, seat);
  lives.exit(seat.pid);
  // The exited leader left its scope, which systemd then collected, so the stop finds no unit.
  world.scopes.loseLeader(scope);
  await world.scopes.stop(scope);
  world.processOf(seat).stopExact = (): Promise<boolean> => Promise.withResolvers<boolean>().promise;

  let isAnswered = false;
  const killed = world.seats.kill(seat.seat).then(() => {
    isAnswered = true;
  });
  await until(() => isAnswered);
  await killed;

  expect(isAnswered).toBe(true);
});

test("a kill leaves alone another process that has its ended leader's pid by then", async () => {
  const { world, lives, seat } = await seatAtCeiling();
  world.processOf(seat).loseReports();
  lives.end(seat.pid);
  const stranger = lives.run(seat.pid);
  expect((await world.seats.kill(seat.seat)).ok).toBe(true);
  expect(lives.presenceOf(stranger)).toBe("alive");
});

test("the stop of an ended pipe seat's scope leaves alone another process that has its next program's pid by then", async () => {
  const seat = await betweenPrograms({ isConnected: false });
  const { world, lives } = seat;
  const stop = holdStop(world);
  await looks(world, 1);
  await seat.registers(NEXT_PID);
  lives.end(NEXT_PID);
  const stranger = lives.run(NEXT_PID);
  await stop.answer();
  expect(world.scopes.running).toEqual([]);
  expect(lives.presenceOf(stranger)).toBe("alive");
});

test("a live leader entering its scope and unreadable evidence outside it both retain the slot", async () => {
  for (const unreadable of ["hide", "obscure"] as const) {
    const { world, lives, seat } = await seatAtCeiling();
    world.scopes.holdLeaderEntering(scopeOf(world, seat));

    const entering = await world.seats.spawn(spawnRequest("eli-2"));

    expect(entering.ok === false && entering.error.kind).toBe("capacityExhausted");
    expect(world.seats.isAlive(seatNamed("eli-1"))).toBe(true);
    lives[unreadable](seat.pid);
    world.scopes.loseLeader(scopeOf(world, seat));
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind, unreadable).toBe("capacityExhausted");
    expect(world.seats.isAlive(seat.seat), unreadable).toBe(true);
  }
});

describe("a kill whose scope's stop finds no unit while its leader's life still runs", () => {
  test("outside its scope, ends that leader through its own handle, and the seat at its exit, never on where it is", async () => {
    const { world, seat } = await seatAtCeiling();
    const scope = scopeOf(world, seat);
    const watched = world.watch(seat.seat);
    world.scopes.loseLeader(scope);
    await world.scopes.stop(scope);

    await world.seats.kill(seat.seat);

    expect(world.processOf(seat).hasExited).toBe(true);
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.seats.list()).toEqual([]);
  });
});
