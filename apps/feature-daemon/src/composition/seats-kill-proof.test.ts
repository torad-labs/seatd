import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { EXIT_EVIDENCE_WAIT_MS } from "#features/seats/seat-control.service.ts";
import { createSeatWorld, exitsHeard, spawnRequest, until } from "./_seat-world.ts";
import {
  episodeOf,
  KILL_EXIT,
  NATURAL_EXIT,
  runStopRetries,
  STOP_ATTEMPT_LIMIT,
  STOP_FAILURES_WITHOUT_END,
  scopeOf,
} from "./_seats-fixtures.ts";

/*
 * What a kill may say about how an episode ended. A request to kill is not a kill: `killed` is stamped only once
 * something proved the kill landed, a scope stop that ended the scope or a SIGKILL exit. Before that proof the exit's
 * own evidence ends the episode, and a scope that never stops leaves the first stamp to the truncation, since a kill
 * that no stop confirmed is no end anyone observed. The first stamp wins, so what is stamped first decides.
 */

describe("a kill of a scoped seat", () => {
  test("whose scope never stops ends faultTruncated, not killed, because no stamp was written before a stop proved it", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    world.scopes.failNextStops(STOP_FAILURES_WITHOUT_END);

    await world.seats.kill(seat.seat);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    await until(() => exitsHeard(watched).length === 1);

    expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
  });

  test("stamps killed the moment its scope stop lands, before the process is seen to exit", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));

    await world.seats.kill(seat.seat);

    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });

  test("keeps the killed stamp a landed stop wrote, whatever the process then reports", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);

    await world.seats.kill(seat.seat);
    world.processOf(seat).exit(NATURAL_EXIT);
    await until(() => exitsHeard(watched).length === 1);

    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    expect(exitsHeard(watched)).toEqual([NATURAL_EXIT]);
  });

  test("whose process exited before the stop answered is killed once the stop lands, as the exit alone would say signaled", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    world.scopes.failNextStops(1);

    await world.seats.kill(seat.seat);
    world.processOf(seat).exit({ code: undefined, signal: "SIGHUP" });
    expect(world.stampOf(seat.episode)).toBeUndefined();
    await runStopRetries(world, 2);
    await until(() => exitsHeard(watched).length === 1);

    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });
});

describe("a kill of a scoped seat whose scope held nothing", () => {
  test("whose leader had already ended ends as its exit shows, since nothing was delivered", async () => {
    const lives = createProcessSignalsMemory();
    const world = createSeatWorld({ isCapping: true, lives });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    lives.end(seat.pid);
    await world.scopes.stop(scopeOf(world, seat));

    await world.seats.kill(seat.seat);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    world.processOf(seat).exit(NATURAL_EXIT);
    await until(() => exitsHeard(watched).length === 1);

    expect(world.stampOf(seat.episode)?.reason).toBe("natural");
  });

  test("whose leader ended and never reports ends faultTruncated, with no exit claimed", async () => {
    const lives = createProcessSignalsMemory();
    const world = createSeatWorld({ isCapping: true, lives });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    lives.end(seat.pid);
    await world.scopes.stop(scopeOf(world, seat));
    world.scopes.loseLeader(scopeOf(world, seat));

    await world.seats.kill(seat.seat);
    await world.spawned(spawnRequest("eli-1"));

    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
  });

  test("whose leader may still run, its life never read, is ended through its own handle and stamped killed", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    await world.scopes.stop(scopeOf(world, seat));
    world.scopes.loseLeader(scopeOf(world, seat));

    await world.seats.kill(seat.seat);

    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });
});

describe("a kill of a scopeless seat", () => {
  test("stamps killed when its exit is the SIGKILL it was sent", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);

    await world.seats.kill(seat.seat);
    await until(() => exitsHeard(watched).length === 1);

    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });

  test("whose signal landed on a process that had already ended on its own stamps what the exit shows, never killed", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    const held = world.processOf(seat);
    held.signal = (): void => undefined;

    await world.seats.kill(seat.seat);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    held.exit(NATURAL_EXIT);
    await until(() => exitsHeard(watched).length === 1);

    expect(world.stampOf(seat.episode)?.reason).toBe("natural");
    expect(exitsHeard(watched)).toEqual([NATURAL_EXIT]);
  });

  test("stamps killed at once when the process's exact handle confirmed the Stop, whatever its exit then says", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    const held = world.processOf(seat);
    held.stopExact = (): Promise<boolean> => Promise.resolve(true);

    const stopping = world.seats.killEpisode(episodeOf(seat));
    await until(() => world.stampOf(seat.episode) !== undefined);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
    world.clock.advance(EXIT_EVIDENCE_WAIT_MS);
    expect((await stopping).isStopped).toBe(true);
    held.exit(NATURAL_EXIT);
    await until(() => exitsHeard(watched).length === 1);

    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });
});
