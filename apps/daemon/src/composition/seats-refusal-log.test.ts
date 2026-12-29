import { describe, expect, test } from "bun:test";
import type { MemoryLogLine } from "@seatd/host/logger.memory";
import { REFUSAL_LOG_WINDOW_MS } from "#features/seats/seat-refusal-log.service.ts";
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
  await world.spawned(spawnRequest("lab-1"));
  await world.spawned(spawnRequest("lab-2"));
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
  await world.seats.spawn(spawnRequest("lab-3"));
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
  test("records occupancy by requester, identifying an attach token only by its kind", async () => {
    const world = await fullWorld();
    await world.seats.spawn(spawnRequest("lab-3"));
    expect(refusalLines(world)).toEqual([{ level: "warn", message: REFUSED, fields: FIRST }]);
    await world.seats.spawn(spawnRequest("lab-4", { requester: { kind: "host" } }));
    await world.seats.spawn(spawnRequest("lab-5", { requester: { kind: "seat", seat: seatNamed("lab-1") } }));
    expect(refusalLines(world).map((line) => line.fields?.requester)).toEqual(["gym", "host", "seat:lab-1"]);
    const requester = { kind: "attach", seat: seatNamed("lab-1"), mintId: "mint-secret" } as const;
    await world.seats.spawn(spawnRequest("lab-3", { requester }));
    expect(fieldsOf(world)).toEqual([
      FIRST,
      { ...FIRST, requester: "host" },
      { ...FIRST, requester: "seat:lab-1" },
      { ...FIRST, requester: "attach" },
    ]);
    expect(JSON.stringify(world.logger.lines())).not.toContain("mint-secret");
  });
});

describe("a retry loop at the ceiling", () => {
  test("emits one held-back count per window until a quiet window releases its timer", async () => {
    const world = await fullWorld();
    const quiet = world.clock.pendingTimers;
    await retry(world, RETRIES);
    expect(fieldsOf(world)).toEqual([FIRST]);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS - 1);
    expect(fieldsOf(world)).toEqual([FIRST]);
    world.clock.advance(1);
    expect(refusalLines(world).map((line) => line.message)).toEqual([REFUSED, HELD_BACK]);
    expect(fieldsOf(world)).toEqual([FIRST, SUMMARY]);
    await retry(world, 2);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([FIRST, SUMMARY, { ...SUMMARY, held: 2 }]);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(world.clock.pendingTimers).toBe(quiet);
  });

  test("a full roster rejects once per requester in the journal and reports held retries even after admission reopens", async () => {
    const world = createSeatWorld({ maxSeats: CEILING });
    const first = await world.spawned(spawnRequest("lab-1"));
    await world.spawned(spawnRequest("lab-2"));
    const refused = await world.seats.spawn(spawnRequest("lab-3"));
    await world.seats.spawn(spawnRequest("lab-4"));
    expect(refused).toEqual({
      ok: false,
      error: {
        kind: "capacityExhausted",
        detail: "SEAT_CAPACITY_EXHAUSTED: 2/2 seats occupied (2 live, 0 exited-with-pending-scope)",
      },
    });
    expect(world.journalKinds()).toEqual(["spawn_rejected_capacity"]);
    expect(world.seats.liveCount()).toBe(2);
    await retry(world, RETRIES - 2);
    world.processOf(first).exit(NATURAL_EXIT);
    await until(() => world.seats.liveCount() < CEILING);
    expect(world.seats.liveCount()).toBe(1);
    await world.spawned(spawnRequest("lab-3"));
    expect(world.seats.liveCount()).toBe(CEILING);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([FIRST, SUMMARY]);
  });
});

describe("what the log keeps of a requester", () => {
  test("a quiet window releases the requester; a fresh burst is flushed exactly once at drain", async () => {
    const world = await fullWorld();
    const quiet = world.clock.pendingTimers;
    await world.seats.spawn(spawnRequest("lab-3"));
    expect(world.clock.pendingTimers).toBe(quiet + 1);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(world.clock.pendingTimers).toBe(quiet);
    await world.seats.spawn(spawnRequest("lab-3"));
    expect(fieldsOf(world)).toEqual([FIRST, FIRST]);
    await retry(world, RETRIES - 1);
    await world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS });
    expect(fieldsOf(world)).toEqual([FIRST, FIRST, SUMMARY]);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    expect(fieldsOf(world)).toEqual([FIRST, FIRST, SUMMARY]);
  });
});
