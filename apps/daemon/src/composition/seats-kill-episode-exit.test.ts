import { describe, expect, test } from "bun:test";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { EXIT_EVIDENCE_WAIT_MS } from "#features/seats/seat-control.service.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";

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
  test("the Stop receipt names only a reported signal, never a guessed cause for an unobserved exit", async () => {
    for (const [label, report, evidence] of [
      ["requested", { code: undefined, signal: "SIGKILL" }, { code: undefined, signal: "SIGKILL" }],
      ["other", { code: undefined, signal: "SIGTERM" }, { code: undefined, signal: "SIGTERM" }],
      ["unobserved", UNOBSERVED_EXIT, undefined],
    ] as const) {
      const world = createSeatWorld();
      const { episode, held } = await childOf(world);
      held.stopExact = (): Promise<boolean> => Promise.resolve(true);
      const stopping = world.seats.killEpisode(episode);
      await turns();
      held.exit(report);
      expect(await stopping, label).toEqual({ isStopped: true, exit: evidence });
      expect(await world.seats.killEpisode(episode), label).toEqual({ isStopped: false, exit: undefined });
    }
  });
});

describe("a Stop by episode whose exit nobody saw, or that was not delivered", () => {
  test("answers a delivery whose exit was not seen in time with no exit, and invents none", async () => {
    const world = createSeatWorld();
    const { episode, held } = await childOf(world);
    held.stopExact = (): Promise<boolean> => Promise.resolve(true);

    const stopping = world.seats.killEpisode(episode);
    const watched = world.watch(seatNamed("child"));
    await turns();
    await until(() => world.stampOf(episode) !== undefined);
    expect(world.stampOf(episode)?.reason).toBe("killed");
    world.clock.advance(EXIT_EVIDENCE_WAIT_MS);
    expect(await stopping).toEqual({ isStopped: true, exit: undefined });
    expect(world.seats.summary(seatNamed("child"))?.exit).toBeUndefined();
    held.exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    expect(world.stampOf(episode)?.reason).toBe("killed");
  });
});

describe("a Stop by episode that is not for a live episode of a process", () => {
  test("a scope's acknowledgement claims no exit of the leader it was never shown to end", async () => {
    const world = createSeatWorld({ isCapping: true });
    const { episode, held } = await childOf(world);

    expect(await world.seats.killEpisode(episode)).toEqual({ isStopped: true, exit: undefined });
    expect(held.signals).toEqual([]);
  });
});
