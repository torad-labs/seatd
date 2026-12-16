import { describe, expect, test } from "bun:test";
import { createSeatWorld, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import {
  CAPACITY_RECHECK_MS,
  type HeldWait,
  holdOne,
  look,
  released,
  startWait,
  untilHeld,
} from "./_seats-capacity.ts";
import { NATURAL_EXIT, OLD_SCOPE } from "./_seats-fixtures.ts";

/*
 * How callers waiting for a seat slot ask the host, and how the quiesce ends them (docs/architecture.md, "Waiting for
 * a seat slot"), over the real seat service wired as the daemon root wires it (`_seat-world.ts`), with the host's
 * containment at the fake edge: one question out at a time and one more when a change asked meanwhile, a change while
 * the survivor set is unknown asking the host, callers arriving within a period reusing the last answer, and the
 * quiesce answering every caller at once.
 */

/** How many callers arrive within one period, and how far apart on the clock. */
const ARRIVALS = 200;
const ARRIVAL_GAP_MS = 20;

/** Whether a held caller has been answered, after the promise turns its answer takes. */
async function answered(held: HeldWait): Promise<void> {
  await until(() => held.answer() !== undefined);
}

/** Starts `left` callers one after another, `ARRIVAL_GAP_MS` apart, each held before the next arrives. */
async function arriveEach(world: SeatWorld, left: number): Promise<void> {
  if (left === 0) {
    return;
  }
  startWait(world);
  await untilHeld(world, ARRIVALS - left + 1);
  world.clock.advance(ARRIVAL_GAP_MS);
  await arriveEach(world, left - 1);
}

describe("the quiesce", () => {
  test("answers a held caller quiesced at once, keeps nothing for it, and answers every caller after it quiesced though a slot opens", async () => {
    const world = createSeatWorld({ maxSeats: 1 });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const timersBefore = world.clock.pendingTimers;
    const held = await holdOne(world);
    world.seats.endCapacityWaits();
    await answered(held);
    expect(held.answer()).toEqual({ kind: "quiesced" });
    expect(world.clock.pendingTimers).toBe(timersBefore);
    world.processOf(seat).exit(NATURAL_EXIT);
    expect(await look(world)).toEqual({ kind: "quiesced" });
  });
});

describe("a question to the host", () => {
  test("asked by a period while the last is still out is asked once that one answers, so a survivor that ended meanwhile is found", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.seats.scanForeignScopes();
    const held = await holdOne(world);
    const scan = world.scopes.holdNextScan();
    world.clock.advance(CAPACITY_RECHECK_MS);
    await world.scopes.stop(OLD_SCOPE);
    world.clock.advance(CAPACITY_RECHECK_MS);
    scan.answer();
    await answered(held);
    expect(held.answer()).toEqual(released());
  });

  test("is asked when a seat ends while the survivor set is unknown, so the slot it frees is found at once", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    const seat = await world.spawned(spawnRequest("eli-1"));
    // The daemon's scan and the caller's own both fail, so the caller is held with the survivor set unknown.
    world.scopes.failNextScans(2);
    await world.seats.scanForeignScopes();
    const held = await holdOne(world);
    expect((await look(world)).kind).toBe("full");
    world.processOf(seat).exit(NATURAL_EXIT);
    await answered(held);
    expect(held.answer()).toEqual(released());
  });

  test("is asked once for two hundred callers arriving within one period, not once for each", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.spawned(spawnRequest("eli-1"));
    const before = { ...world.scopes.asked };
    await arriveEach(world, ARRIVALS);
    expect({
      scans: world.scopes.asked.scans - before.scans,
      memberships: world.scopes.asked.memberships - before.memberships,
    }).toEqual({ scans: 1, memberships: 1 });
  });
});
