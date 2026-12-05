import { describe, expect, test } from "bun:test";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { EXIT_EVIDENCE_WAIT_MS } from "#features/seats/seat-control.service.ts";
import { createSeatWorld, type SeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";

/*
 * What a Stop by episode says of how the process ended. The exit is the process's own, as its handle reported it by
 * the time of the answer: it rides with a positive Stop, never stands for the Stop, and is left out where nothing
 * saw the process end. A scope's acknowledgement says the scope stopped, and claims no exit of its leader.
 */

const SETTLE_TURNS = 20;

async function turns(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

async function childOf(world: SeatWorld): Promise<{
  readonly episode: NonNullable<Awaited<ReturnType<SeatWorld["spawned"]>>["episode"]>;
  readonly held: ReturnType<SeatWorld["processOf"]>;
}> {
  const spawned = await world.spawned(spawnRequest("child"));
  if (spawned.episode === undefined) {
    throw new Error("the child has no episode");
  }
  return { episode: spawned.episode, held: world.processOf(spawned) };
}

describe("a Stop by episode of a process held by its own handle", () => {
  test("carries the exit the process was seen to have when the Stop ended it", async () => {
    const world = createSeatWorld();
    const { episode } = await childOf(world);

    expect(await world.seats.killEpisode(episode)).toEqual({
      isStopped: true,
      exit: { code: undefined, signal: "SIGKILL" },
    });
  });

  test("waits for an exit that follows the delivery by a turn, as a holder's does", async () => {
    const world = createSeatWorld();
    const { episode, held } = await childOf(world);
    held.stopExact = (): Promise<boolean> => Promise.resolve(true);

    const stopping = world.seats.killEpisode(episode);
    await turns();
    held.exit({ code: undefined, signal: "SIGKILL" });

    expect(await stopping).toEqual({ isStopped: true, exit: { code: undefined, signal: "SIGKILL" } });
  });
});

describe("a Stop by episode whose exit nobody saw, or that was not delivered", () => {
  test("answers a delivery whose exit was not seen in time with no exit, and invents none", async () => {
    const world = createSeatWorld();
    const { episode, held } = await childOf(world);
    held.stopExact = (): Promise<boolean> => Promise.resolve(true);

    const stopping = world.seats.killEpisode(episode);
    await turns();
    world.clock.advance(EXIT_EVIDENCE_WAIT_MS);

    expect(await stopping).toEqual({ isStopped: true, exit: undefined });
    expect(world.seats.summary(seatNamed("child"))?.exit).toBeUndefined();
  });

  test("claims no exit of a process whose end nobody saw, as one a lost holder never reported", async () => {
    const world = createSeatWorld();
    const { episode, held } = await childOf(world);
    held.stopExact = (): Promise<boolean> => Promise.resolve(true);

    const stopping = world.seats.killEpisode(episode);
    await turns();
    held.exit(UNOBSERVED_EXIT);

    expect(await stopping).toEqual({ isStopped: true, exit: undefined });
  });

  test("says the exit it saw, not the Stop's kill, when another signal ended the process first", async () => {
    const world = createSeatWorld();
    const { episode, held } = await childOf(world);
    held.stopExact = (): Promise<boolean> => Promise.resolve(true);

    const stopping = world.seats.killEpisode(episode);
    await turns();
    held.exit({ code: undefined, signal: "SIGTERM" });

    expect(await stopping).toEqual({ isStopped: true, exit: { code: undefined, signal: "SIGTERM" } });
  });

  test("says nothing of an exit when the Stop was not delivered", async () => {
    const world = createSeatWorld();
    const { episode, held } = await childOf(world);
    held.stopExact = (): Promise<boolean> => Promise.resolve(false);

    expect(await world.seats.killEpisode(episode)).toEqual({ isStopped: false, exit: undefined });
  });
});

describe("a Stop by episode that is not for a live episode of a process", () => {
  test("a scope's acknowledgement claims no exit of the leader it was never shown to end", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { episode, held } = await childOf(world);

    expect(await world.seats.killEpisode(episode)).toEqual({ isStopped: true, exit: undefined });
    expect(held.signals).toEqual([]);
  });

  test("an episode that is not live answers no stop and no exit", async () => {
    const world = createSeatWorld();
    const { episode } = await childOf(world);
    await world.seats.killEpisode(episode);

    expect(await world.seats.killEpisode(episode)).toEqual({ isStopped: false, exit: undefined });
  });
});
