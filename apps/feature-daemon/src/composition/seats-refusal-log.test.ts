import { describe, expect, test } from "bun:test";
import { REFUSAL_LOG_WINDOW_MS } from "#features/seats/seat-refusal-log.service.ts";
import type { MemoryLogLine } from "#kernel/logger.memory.ts";
import { createSeatWorld, type SeatWorld, spawnRequest } from "./_seat-world.ts";

/*
 * What the daemon's log says about a refused spawn, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`) with the fake clock and the in-memory log: one line for each requester and refusal kind each
 * window, the count of those held back on the next line, and nothing the spawn asked to run.
 */

/** The ceiling the worlds run at, and how many retries a loop makes. */
const CEILING = 2;
const RETRIES = 25;

const REFUSAL_MESSAGE = "a spawn was refused";

/** A world filled to its ceiling by the `gym` role. */
async function fullWorld(): Promise<SeatWorld> {
  const world = createSeatWorld({ maxSeats: CEILING });
  await world.spawned(spawnRequest("eli-1"));
  await world.spawned(spawnRequest("eli-2"));
  return world;
}

function refusalLines(world: SeatWorld): readonly MemoryLogLine[] {
  return world.logger.lines().filter((line) => line.message === REFUSAL_MESSAGE);
}

async function retry(world: SeatWorld, times: number): Promise<void> {
  if (times === 0) {
    return;
  }
  await world.seats.spawn(spawnRequest("eli-3"));
  await retry(world, times - 1);
}

describe("a spawn refused at the ceiling", () => {
  test("writes one line naming the kind, the requester and the occupancy", async () => {
    const world = await fullWorld();
    await world.seats.spawn(spawnRequest("eli-3"));
    expect(refusalLines(world)).toEqual([
      {
        level: "warn",
        message: REFUSAL_MESSAGE,
        fields: { kind: "capacityExhausted", requester: "gym", occupancy: "2/2" },
      },
    ]);
  });

  test("gives a second requester its own line", async () => {
    const world = await fullWorld();
    await world.seats.spawn(spawnRequest("eli-3"));
    await world.seats.spawn(spawnRequest("eli-4", { requester: { kind: "host" } }));
    expect(refusalLines(world).map((line) => line.fields?.requester)).toEqual(["gym", "host"]);
  });

  test("writes no further line for a retry loop inside the window", async () => {
    const world = await fullWorld();
    await retry(world, RETRIES);
    expect(refusalLines(world)).toHaveLength(1);
  });

  test("says on the next line after the window how many were held back", async () => {
    const world = await fullWorld();
    await retry(world, RETRIES);
    world.clock.advance(REFUSAL_LOG_WINDOW_MS);
    await retry(world, 1);
    expect(refusalLines(world).map((line) => line.fields)).toEqual([
      { kind: "capacityExhausted", requester: "gym", occupancy: "2/2" },
      { kind: "capacityExhausted", requester: "gym", occupancy: "2/2", held: RETRIES - 1 },
    ]);
  });

  test("does not hold back a refusal of another kind", async () => {
    const world = await fullWorld();
    await world.seats.spawn(spawnRequest("eli-3"));
    await world.seats.spawn(spawnRequest("eli-1"));
    expect(refusalLines(world).map((line) => line.fields?.kind)).toEqual([
      "capacityExhausted",
      "alreadyLive",
    ]);
  });
});

describe("a spawn refused for its provider", () => {
  test("writes a line without the command it asked to run", async () => {
    const world = createSeatWorld();
    await world.seats.spawn(
      spawnRequest("eli-1", {
        provider: "missing-program",
        extraArgs: ["--secret-argument"],
        env: { secretVariable: "secret-value" },
      }),
    );
    expect(refusalLines(world)).toEqual([
      {
        level: "warn",
        message: REFUSAL_MESSAGE,
        fields: { kind: "providerUntrusted", requester: "gym" },
      },
    ]);
    expect(JSON.stringify(world.logger.lines())).not.toContain("secret");
  });
});
