import { describe, expect, test } from "bun:test";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { HANDOVER_DEADLINE_MS, HOLDING } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { runStopRetries, STOP_ATTEMPT_LIMIT } from "./_seats-fixtures.ts";

/*
 * A stuck seat's background heal of its wedged scope (06-state-machines.md, `stuck`), over the real seat service wired
 * as the daemon root wires it (`_seat-world.ts`): a stop the host's containment throws on is tried again on the next
 * tick of the heal, as a failed one is, and a planned stop that hands the seats to the holder leaves no heal armed.
 */

/** How long a stuck seat waits between background attempts to heal its wedged scope. */
const STUCK_SCOPE_HEAL_MS = 30_000;

/** A world with one seat whose scope would not stop, now stuck, holding its name and its slot. */
async function stuckSeat(world: SeatWorld): Promise<void> {
  world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);
  const seat = await world.spawned(spawnRequest("eli-1"));
  const watched = world.watch(seat.seat);
  world.processOf(seat).exit({ code: 0, signal: undefined });
  await until(() => world.scopes.stops.length === 1);
  await runStopRetries(world, STOP_ATTEMPT_LIMIT);
  await until(() => exitsHeard(watched).length === 1);
}

describe("a stuck seat's heal", () => {
  test("tries again after a stop that throws, and heals once a stop ends the scope", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    await stuckSeat(world);
    expect(world.seats.liveCount()).toBe(1);
    const { stop } = world.scopes;
    let thrown = 0;
    world.scopes.stop = (scope: ScopeName, leader?: number): Promise<ScopeStopOutcome> => {
      world.scopes.stop = stop;
      thrown += 1;
      return Promise.reject(new Error(`the bus dropped the stop of ${scope} (${String(leader)})`));
    };

    world.clock.advance(STUCK_SCOPE_HEAL_MS);
    await until(() => thrown === 1 && world.clock.pendingTimers > 0);
    expect(world.seats.liveCount()).toBe(1);

    world.clock.advance(STUCK_SCOPE_HEAL_MS);
    await until(() => world.seats.liveCount() === 0);
    expect(world.scopes.running).toEqual([]);
  });

  test("is not left armed after the seats are handed to the holder", async () => {
    const world = createSeatWorld({ isCapping: true, holding: HOLDING });
    await stuckSeat(world);
    expect(world.clock.pendingTimers).toBeGreaterThan(0);
    await world.seats.drain({ deadlineMs: HANDOVER_DEADLINE_MS });
    expect(world.clock.pendingTimers).toBe(0);
  });
});
