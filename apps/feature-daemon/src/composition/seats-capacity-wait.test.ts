import { describe, expect, test } from "bun:test";
import { guardRows } from "#features/seats/_seat-lifecycle-guard-rows.ts";
import { killRows } from "#features/seats/_seat-lifecycle-kill-rows.ts";
import { tableRows } from "#features/seats/_seat-lifecycle-table-rows.ts";
import { occupiesCapacity } from "#features/seats/seat-capacity.policy.ts";
import type { CapacityWaitOutcome } from "#features/seats/seat-capacity-wait.types.ts";
import { createSeatWorld, spawnRequest } from "./_seat-world.ts";
import { look, released, startWait, untilHeld, WAIT_MS } from "./_seats-capacity.ts";
import { NATURAL_EXIT } from "./_seats-fixtures.ts";

/*
 * A caller waiting for a seat slot (`waitCapacity`, docs/architecture.md "Waiting for a seat slot"), over the real
 * seat service wired as the daemon root wires it (`_seat-world.ts`): answered at once below the ceiling, held at it,
 * let go at its deadline or when its connection closes with nothing kept for it, and released together with every
 * other caller by the one opening. Which transitions release it is `seats-capacity-release.test.ts`.
 */

/** A deadline a test runs out on the clock. */
const SHORT_WAIT_MS = 1000;

/** More promise turns than a caller's arrival takes, from its call to its being held. */
const ARRIVAL_TURNS = 40;

/**
 * The lifecycle machine's transitions that free a slot, by the states they leave and enter. Each is proven to release
 * a held caller in `seats-capacity-release.test.ts`, under the test named after it.
 */
const OPENING_TRANSITIONS: readonly string[] = [
  "exitedAwaitingScope to settled",
  "killing to settled",
  "live to settled",
  "spawning to removed",
  "stuck to removed",
];

describe("a caller below the ceiling", () => {
  test("is answered at once that a spawn would be admitted, without being held", async () => {
    const world = createSeatWorld({ maxSeats: 2 });
    await world.spawned(spawnRequest("eli-1"));
    const timersBefore = world.clock.pendingTimers;
    expect(await world.seats.waitCapacity({ timeoutMs: WAIT_MS })).toEqual({
      kind: "available",
      reading: { occupied: 1, survivors: 0, maxSeats: 2, isSurvivorSetKnown: true, waiters: 0 },
      hasWaited: false,
    });
    expect(world.clock.pendingTimers).toBe(timersBefore);
  });
});

describe("a caller at the ceiling", () => {
  test("with a deadline of 0 only looks: full, not held", async () => {
    const world = createSeatWorld({ maxSeats: 1 });
    await world.spawned(spawnRequest("eli-1"));
    expect(await look(world)).toEqual({
      kind: "full",
      reading: { occupied: 1, survivors: 0, maxSeats: 1, isSurvivorSetKnown: true, waiters: 0 },
      hasWaited: false,
    });
  });

  test("is held, and answered full with the count when its deadline comes first", async () => {
    const world = createSeatWorld({ maxSeats: 1 });
    await world.spawned(spawnRequest("eli-1"));
    const timersBefore = world.clock.pendingTimers;
    const held = startWait(world, { timeoutMs: SHORT_WAIT_MS });
    await untilHeld(world, 1);
    expect(held.answer()).toBeUndefined();
    world.clock.advance(SHORT_WAIT_MS);
    expect(await held.done).toEqual({
      kind: "full",
      reading: { occupied: 1, survivors: 0, maxSeats: 1, isSurvivorSetKnown: true, waiters: 0 },
      hasWaited: true,
    });
    expect(world.clock.pendingTimers).toBe(timersBefore);
  });

  test("whose connection closes is let go, and the seat service keeps nothing for it", async () => {
    const world = createSeatWorld({ maxSeats: 1 });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const timersBefore = world.clock.pendingTimers;
    const connection = new AbortController();
    const held = startWait(world, { connectionLost: connection.signal });
    await untilHeld(world, 1);
    expect(world.clock.pendingTimers).toBeGreaterThan(timersBefore);
    connection.abort();
    expect(await held.done).toEqual({ kind: "dropped" });
    await untilHeld(world, 0);
    expect(world.clock.pendingTimers).toBe(timersBefore);
    world.processOf(seat).exit(NATURAL_EXIT);
    expect(await look(world)).toMatchObject({ kind: "available", reading: { waiters: 0 } });
  });

  test("whose connection closed before it was counted is let go without being held", async () => {
    const world = createSeatWorld({ maxSeats: 1 });
    await world.spawned(spawnRequest("eli-1"));
    const timersBefore = world.clock.pendingTimers;
    const connection = new AbortController();
    connection.abort();
    expect(await world.seats.waitCapacity({ timeoutMs: WAIT_MS, connectionLost: connection.signal })).toEqual(
      {
        kind: "dropped",
      },
    );
    expect(world.clock.pendingTimers).toBe(timersBefore);
  });
});

/** Lets `turns` promise turns pass, without the clock. */
async function passTurns(turns: number): Promise<void> {
  if (turns === 0) {
    return;
  }
  await Promise.resolve();
  await passTurns(turns - 1);
}

/** A caller arrives at the ceiling, and the one seat ends `turns` promise turns into its arrival: what it is told. */
async function endingDuringArrival(turns: number): Promise<CapacityWaitOutcome["kind"]> {
  const world = createSeatWorld({ maxSeats: 1 });
  const seat = await world.spawned(spawnRequest("eli-1"));
  const held = startWait(world);
  await passTurns(turns);
  world.processOf(seat).exit(NATURAL_EXIT);
  await passTurns(ARRIVAL_TURNS);
  world.clock.advance(WAIT_MS);
  return (await held.done).kind;
}

/** Each arrival from `turns` on, one after another, then the ones before it. */
async function arrivalsFrom(turns: number): Promise<readonly CapacityWaitOutcome["kind"][]> {
  if (turns === ARRIVAL_TURNS) {
    return [];
  }
  const kind = await endingDuringArrival(turns);
  return [kind, ...(await arrivalsFrom(turns + 1))];
}

describe("a seat that ends while a caller arrives", () => {
  test("is never missed: the caller is told a slot is open, whichever turn of its arrival the seat ended in", async () => {
    expect(await arrivalsFrom(0)).toEqual(Array.from({ length: ARRIVAL_TURNS }, () => "available"));
  });
});

describe("one opening", () => {
  test("releases every held caller, a hint and not a reservation: the next spawn decides", async () => {
    const world = createSeatWorld({ maxSeats: 1 });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const timersBefore = world.clock.pendingTimers;
    const first = startWait(world);
    await untilHeld(world, 1);
    const second = startWait(world);
    await untilHeld(world, 2);
    world.processOf(seat).exit(NATURAL_EXIT);
    expect(await Promise.all([first.done, second.done])).toEqual([
      released({ waiters: 1 }),
      released({ waiters: 1 }),
    ]);
    expect(world.clock.pendingTimers).toBeLessThanOrEqual(timersBefore);
    await world.spawned(spawnRequest("eli-2"));
    const refused = await world.seats.spawn(spawnRequest("eli-3"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
  });
});

describe("the transitions that release a held caller", () => {
  test("are the lifecycle table's rows that leave a slot-holding state for one that holds none", () => {
    const opening = [...tableRows, ...guardRows, ...killRows]
      .filter((row) => occupiesCapacity(row.from) && !occupiesCapacity(row.to))
      .map((row) => `${row.from.kind} to ${row.to.kind}`);
    expect([...new Set(opening)].sort()).toEqual([...OPENING_TRANSITIONS]);
  });
});
