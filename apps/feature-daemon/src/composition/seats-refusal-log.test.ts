import { describe, expect, test } from "bun:test";
import { REFUSAL_LOG_WINDOW_MS } from "#features/seats/seat-refusal-log.service.ts";
import type { MemoryLogLine } from "#kernel/logger.memory.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest, until } from "./_seat-world.ts";
import { DRAIN_DEADLINE_MS, NATURAL_EXIT } from "./_seats-fixtures.ts";

/*
 * What the daemon's log says about a refused spawn, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`) with the fake clock and the in-memory log: one line for each requester and refusal kind, the
 * refusals of a retry loop counted and told once its window ends, and nothing kept once the log has said it all.
 */

/** The ceiling the worlds run at, and how many retries a loop makes. */
const CEILING = 2;
const RETRIES = 25;

const REFUSED = "a spawn was refused";
const HELD_BACK = "spawns were refused and their lines held back";

/** A world filled to its ceiling by the `gym` role. */
async function fullWorld(): Promise<SeatWorld> {
  const world = createSeatWorld({ maxSeats: CEILING });
  await world.spawned(spawnRequest("eli-1"));
  await world.spawned(spawnRequest("eli-2"));
  return world;
}

/** The refusal lines, whole: every line the log holds about refused spawns. */
function refusalLines(world: SeatWorld): readonly MemoryLogLine[] {
  return world.logger.lines().filter((line) => line.message === REFUSED || line.message === HELD_BACK);
}

function fieldsOf(world: SeatWorld): readonly unknown[] {
  return refusalLines(world).map((line) => line.fields);
}

async function retry(world: SeatWorld, times: number): Promise<void> {
  if (times === 0) {
    return;
  }
  await world.seats.spawn(spawnRequest("eli-3"));
  await retry(world, times - 1);
}

const FIRST: Readonly<Record<string, unknown>> = {
  kind: "capacityExhausted",
  requester: "gym",
  occupancy: "2/2",
};
const SUMMARY: Readonly<Record<string, unknown>> = {
  kind: "capacityExhausted",
  requester: "gym",
  held: RETRIES - 1,
};

describe("a spawn refused at the ceiling", () => {
  test("writes one line naming the kind, the requester and the occupancy", async () => {
    const world = await fullWorld();
    await world.seats.spawn(spawnRequest("eli-3"));
    expect(refusalLines(world)).toEqual([{ level: "warn", message: REFUSED, fields: FIRST }]);
  });

  test("gives each requester its own line, a seat's as the daemon spells it everywhere", async () => {
    const world = await fullWorld();
    await world.seats.spawn(spawnRequest("eli-3"));
    await world.seats.spawn(spawnRequest("eli-4", { requester: { kind: "host" } }));
    await world.seats.spawn(spawnRequest("eli-5", { requester: { kind: "seat", seat: seatNamed("eli-1") } }));
    expect(refusalLines(world).map((line) => line.fields?.requester)).toEqual(["gym", "host", "seat:eli-1"]);
  });

  test("names an attach principal by its kind alone, never its seat or mint id", async () => {
    const world = await fullWorld();
    const requester = { kind: "attach", seat: seatNamed("eli-1"), mintId: "mint-secret" } as const;
    await world.seats.spawn(spawnRequest("eli-3", { requester }));
    expect(fieldsOf(world)).toEqual([{ ...FIRST, requester: "attach" }]);
    expect(JSON.stringify(world.logger.lines())).not.toContain("mint-secret");
  });
});

describe("a retry loop at the ceiling", () => {
  test("writes no further line inside the window", async () => {
    const world = await fullWorld();
    await retry(world, RETRIES);
    expect(fieldsOf(world)).toEqual([FIRST]);
  });

  test("tells how many were held back when the window ends, and not a tick before", async () => {
    const world = await fullWorld();
    await retry(world, RETRIES);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS - 1);
    expect(fieldsOf(world)).toEqual([FIRST]);
    world.clock.advance(1);
    expect(refusalLines(world).map((line) => line.message)).toEqual([REFUSED, HELD_BACK]);
    expect(fieldsOf(world)).toEqual([FIRST, SUMMARY]);
  });

  test("tells the held-back refusals of a burst that ends in a success, with no refusal after the window", async () => {
    const world = createSeatWorld({ maxSeats: CEILING });
    const first = await world.spawned(spawnRequest("eli-1"));
    await world.spawned(spawnRequest("eli-2"));
    await retry(world, RETRIES);
    world.processOf(first).exit(NATURAL_EXIT);
    await until(() => world.seats.liveCount() < CEILING);
    await world.spawned(spawnRequest("eli-3"));
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([FIRST, SUMMARY]);
  });
});

describe("what the log keeps of a requester", () => {
  test("opens a new window after the held-back line, and tells what it holds back in turn", async () => {
    const world = await fullWorld();
    await retry(world, RETRIES);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    await retry(world, 2);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([FIRST, SUMMARY, { ...SUMMARY, held: 2 }]);
  });

  test("keeps nothing once a window ends with nothing held back, and the next refusal is a whole line again", async () => {
    const world = await fullWorld();
    const quiet = world.clock.pendingTimers;
    await world.seats.spawn(spawnRequest("eli-3"));
    expect(world.clock.pendingTimers).toBe(quiet + 1);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(world.clock.pendingTimers).toBe(quiet);
    await world.seats.spawn(spawnRequest("eli-3"));
    expect(fieldsOf(world)).toEqual([FIRST, FIRST]);
  });

  test("keeps nothing after the held-back line once the next window is quiet", async () => {
    const world = await fullWorld();
    const quiet = world.clock.pendingTimers;
    await retry(world, RETRIES);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(world.clock.pendingTimers).toBe(quiet);
  });

  test("says at the daemon's drain what is still held back", async () => {
    const world = await fullWorld();
    await retry(world, RETRIES);
    await world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS });
    expect(fieldsOf(world)).toEqual([FIRST, SUMMARY]);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([FIRST, SUMMARY]);
  });
});
