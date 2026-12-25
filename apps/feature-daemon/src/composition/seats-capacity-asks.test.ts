import { describe, expect, test } from "bun:test";
import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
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

/** How many reads of who is in a scope the guard lets through before it refuses, and how many promise turns a test waits. */
const MEMBERSHIP_READ_LIMIT = 20;
const SETTLE_TURNS = 50;

/**
 * Counts the host's reads of who is in a scope, one for each live seat a question to the host reconciles, and refuses
 * past a limit, so a question that asks again without end fails its test instead of holding the promise queue forever.
 */
function countMembershipReads(world: SeatWorld): { reads: number } {
  const { membership } = world.scopes;
  const read = membership.membership.bind(membership);
  const counted = { reads: 0 };
  Object.assign(membership, {
    membership: (...args: Parameters<ContainmentMembership["membership"]>): ReturnType<typeof read> => {
      counted.reads += 1;
      if (counted.reads > MEMBERSHIP_READ_LIMIT) {
        throw new Error("the host was asked again without end");
      }
      return read(...args);
    },
  });
  return counted;
}

/** Lets the promise queue run for a fixed number of turns, whatever else is queued. */
async function settle(turnsLeft = SETTLE_TURNS): Promise<void> {
  if (turnsLeft === 0) {
    return;
  }
  await Promise.resolve();
  await settle(turnsLeft - 1);
}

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

  test("answers a caller still asking a slow host quiesced at once, before the host answers", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.seats.scanForeignScopes();
    const scan = world.scopes.holdNextScan();
    const arriving = startWait(world);
    await until(() => world.scopes.asked.scans === 2);
    world.seats.endCapacityWaits();
    await answered(arriving);
    expect(arriving.answer()).toEqual({ kind: "quiesced" });
    scan.answer();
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

describe("a question to the host while a scan another path began is in flight", () => {
  test("that does not need a scan already in flight does not wait on it, and adds no further ask", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    await world.spawned(spawnRequest("eli-1"));
    await world.seats.scanForeignScopes();
    const held = await holdOne(world);
    // A scan another path started is out, though nothing the host could say about it frees a slot.
    const scan = world.scopes.holdNextScan();
    const scanning = world.seats.scanForeignScopes();
    const counted = countMembershipReads(world);
    world.clock.advance(CAPACITY_RECHECK_MS);
    await settle();
    scan.answer();
    await scanning;
    await settle();
    expect(counted.reads).toBe(1);
    expect(held.answer()).toBeUndefined();
  });

  test("that arrives while a spawn's scan is in flight asks again when it answers, and is told a slot that ended meanwhile is open", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.seats.scanForeignScopes();
    // A spawn refused at the ceiling scans, and its slow answer lists the survivor as it runs.
    const scan = world.scopes.holdNextScan();
    const refused = world.seats.spawn(spawnRequest("eli-1"));
    await until(() => world.scopes.asked.scans === 2);
    const arriving = startWait(world);
    await settle();
    await world.scopes.stop(OLD_SCOPE);
    scan.answer();
    await refused;
    await answered(arriving);
    expect(arriving.answer()).toEqual({
      kind: "available",
      reading: { occupied: 0, survivors: 0, maxSeats: 1, isSurvivorSetKnown: true, waiters: 0 },
      hasWaited: false,
    });
  });
});
