import { describe, expect, test } from "bun:test";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import { CAPACITY_RECHECK_MS, holdOne } from "./_seats-capacity.ts";
import { KILL_EXIT, scopeOf } from "./_seats-fixtures.ts";

/*
 * A seat whose leader has not been moved into its scope yet, over the real seat service wired as the daemon root wires
 * it (`_seat-world.ts`). On Linux the leader is the `systemd-run` that starts the scope, and it stays where it was
 * started until systemd has made the scope and moved it in, so the host answers `entering`: no proof the leader left.
 * The checks that end a seat whose leader left its scope (a spawn refused at the ceiling, and a held caller's period
 * of asking again) leave such a seat running, and its own exit ends it.
 */

const SEAT_EXIT = { code: 3, signal: undefined } as const;
/** What `systemd-run` exits with when it could not make the scope. */
const WRAPPER_EXIT = { code: 1, signal: undefined } as const;
/** Past the 2 s after its spawn in which a nonzero exit is a failed launch (`seat-exit.policy.ts`). */
const PAST_LAUNCH_MS = 2500;
/** How a scope's stop ends the program in it. */
const SCOPE_STOP_EXIT = { code: undefined, signal: "SIGTERM" } as const;
/** A process of no seat's, which a caller names as a pipe seat's process in another seat's scope. */
const UNRELATED_PID = 7300;

/** A seat at a ceiling of one whose leader is still entering its scope. */
async function enteringAtCeiling(world: SeatWorld): Promise<Awaited<ReturnType<SeatWorld["spawned"]>>> {
  const seat = await world.spawned(spawnRequest("eli-1"));
  world.scopes.holdLeaderEntering(scopeOf(world, seat));
  return seat;
}

describe("a seat whose leader is still entering its scope", () => {
  test("stays running through a spawn refused at the ceiling, and its own exit is recorded with its code", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    const seat = await enteringAtCeiling(world);
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
    expect(world.seats.isAlive(seat.seat)).toBe(true);
    expect(world.stampOf(seat.episode)).toBeUndefined();

    world.scopes.takeLeader(scopeOf(world, seat));
    world.clock.advance(PAST_LAUNCH_MS);
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit(SEAT_EXIT);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([SEAT_EXIT]);
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "natural", exit: SEAT_EXIT });
  });

  test("that ends before it ever reaches the scope is recorded as a failed launch with its own exit, never as a truncation", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    const seat = await enteringAtCeiling(world);
    await world.seats.spawn(spawnRequest("eli-2"));
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit(WRAPPER_EXIT);
    await until(() => exitsHeard(watched).length === 1);
    expect(world.stampOf(seat.episode)).toMatchObject({ reason: "spawnFailed", exit: WRAPPER_EXIT });
  });

  test("keeps its slot through a held caller's period of asking again: the caller stays held", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    const seat = await enteringAtCeiling(world);
    const held = await holdOne(world);
    const asked = world.scopes.asked.memberships;
    world.clock.advance(CAPACITY_RECHECK_MS);
    await until(() => world.scopes.asked.memberships > asked);
    expect(held.answer()).toBeUndefined();
    expect(world.seats.isAlive(seat.seat)).toBe(true);
  });
});

describe("another seat's scope whose leader is still entering it", () => {
  test("adopts no process that names it, so a stop of the pipe seat could never stop the seat whose scope it is", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const scope = scopeOf(world, seat);
    world.scopes.holdLeaderEntering(scope);
    const adopted = await world.seats.pipes.adopt({
      requester: { kind: "host" },
      seat: seatNamed("desk-1"),
      pid: UNRELATED_PID,
      scope,
      token: "token-it-carries",
    });
    expect(adopted).toEqual({ ok: false, error: `process ${UNRELATED_PID} does not run in ${scope}` });
    expect(world.seats.isAlive(seat.seat)).toBe(true);
  });
});

describe("a stop that lands while the seat's leader is still entering its scope", () => {
  test("of a leader that never enters, finds no scope, so it ends the leader itself, and the seat ends once, as killed, when the leader has", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    world.scopes.holdLeaderEntering(scopeOf(world, seat));
    const watched = world.watch(seat.seat);
    await world.seats.kill(seat.seat);
    // The seat is not reported stopped until its leader's own end, which the stop brings about.
    await until(() => exitsHeard(watched).length === 1);
    expect(world.processOf(seat).hasExited).toBe(true);
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.journalKinds().filter((kind) => kind === "episode_terminated")).toHaveLength(1);
    expect(world.seats.list()).toEqual([]);
  });
});

describe("a stop that finds no unit just as the seat's leader moves into its scope", () => {
  test("asks the scope's stop again once the leader is inside, and the seat ends once, as killed, at its exit", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const scope = scopeOf(world, seat);
    world.scopes.holdLeaderEntering(scope);
    world.scopes.enterAtNextStop(scope);
    const watched = world.watch(seat.seat);
    await world.seats.kill(seat.seat);
    // The first stop found no unit, and the leader was inside by the time it answered: the scope it moved into is
    // stopped, which ends its program as a scope's stop does.
    expect<readonly unknown[]>(world.scopes.stops).toEqual([scope, scope]);
    expect<readonly unknown[]>(world.scopes.running).not.toContain(scope);
    world.processOf(seat).exit(SCOPE_STOP_EXIT);
    await until(() => exitsHeard(watched).length === 1);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(world.seats.list()).toEqual([]);
  });

  test("two stops at once end a leader that never enters once, through the one kill of its handle", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    world.scopes.holdLeaderEntering(scopeOf(world, seat));
    const watched = world.watch(seat.seat);
    await Promise.all([world.seats.kill(seat.seat), world.seats.kill(seat.seat)]);
    await until(() => exitsHeard(watched).length === 1);
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.journalKinds().filter((kind) => kind === "episode_terminated")).toHaveLength(1);
    expect(world.seats.list()).toEqual([]);
  });
});
