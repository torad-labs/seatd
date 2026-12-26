import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import type { PidIdentity } from "#features/seats/seat-pipe.port.ts";
import type { ScopeStopOutcome, SparedProcesses } from "#features/seats/seat-scopes.port.ts";
import { settle } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, seatNamed, spawnRequest, until } from "./_seat-world.ts";
import {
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

/** The pid a pipe seat's caller started its program under. */
const PIPE_PID = 7100;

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
  test("with no scope or process left, only a reported exit can supply a natural end; a leader that may still run is killed through its own handle", async () => {
    for (const [outcome, exit, reason] of [
      ["reported", NATURAL_EXIT, "natural"],
      ["unheard", UNOBSERVED_EXIT, "faultTruncated"],
    ] as const) {
      const lives = createProcessSignalsMemory();
      const world = createSeatWorld({ isCapping: true, lives });
      const seat = await world.spawned(spawnRequest("eli-1"));
      const watched = world.watch(seat.seat);
      lives.end(seat.pid);
      await world.scopes.stop(scopeOf(world, seat));
      if (outcome === "unheard") {
        world.scopes.loseLeader(scopeOf(world, seat));
      }
      await world.seats.kill(seat.seat);
      expect(world.stampOf(seat.episode), outcome).toBeUndefined();
      if (outcome === "reported") {
        world.processOf(seat).exit(NATURAL_EXIT);
      } else {
        await world.spawned(spawnRequest("eli-1"));
      }
      await until(() => exitsHeard(watched).length === 1);
      expect(exitsHeard(watched), outcome).toEqual([exit]);
      expect(world.stampOf(seat.episode)?.reason, outcome).toBe(reason);
    }

    const world = createSeatWorld({ isCapping: true });
    const unread = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(unread.seat);
    await world.scopes.stop(scopeOf(world, unread));
    world.scopes.loseLeader(scopeOf(world, unread));
    await world.seats.kill(unread.seat);
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    expect(world.stampOf(unread.episode)?.reason).toBe("killed");
  });
});

test("a pipe seat with no scope, whose program exits on the hang-up its kill begins with, is killed, and keeps its name until the whole stop has answered", async () => {
  const world = createSeatWorld();
  const name = seatNamed("desk-1");
  const launch = world.seats.pipes.launch();
  const spawning = world.seats.spawn(spawnRequest("desk-1"), { external: launch.external });
  const { token } = await launch.planned;
  world.pids.run(PIPE_PID);
  world.seats.pipes.report(name, { token, event: { kind: "started", pid: PIPE_PID } });
  const seat = await spawning;
  if (!seat.ok) {
    throw new Error("the pipe seat did not come up");
  }
  const watched = world.watch(name);
  const treeEnded = Promise.withResolvers<void>();
  const { stopTree } = world.pids;
  world.pids.stopTree = async (root: PidIdentity, spared: SparedProcesses): Promise<ScopeStopOutcome> => {
    const outcome = await stopTree(root, spared);
    await treeEnded.promise;
    return outcome;
  };

  const killed = world.seats.kill(name);
  await until(() => world.pids.signals.length === 1);
  const exit = { code: undefined, signal: "SIGHUP" };
  world.seats.pipes.report(name, { token, event: { kind: "exited", exit } });
  await settle();
  expect(world.stampOf(seat.value.episode)).toBeUndefined();
  expect(world.seats.list().map((row) => row.seat)).toEqual([name]);

  treeEnded.resolve();
  await killed;
  expect(world.stampOf(seat.value.episode)?.reason).toBe("killed");
  expect(world.seats.list()).toEqual([]);
  expect(exitsHeard(watched)).toEqual([exit]);
});

test("the same natural exit is stamped killed only if a scope stop already proved delivery", async () => {
  for (const [isCapping, stamp, reason] of [
    [false, undefined, "natural"],
    [true, "killed", "killed"],
  ] as const) {
    const world = createSeatWorld({ isCapping });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    const held = world.processOf(seat);
    if (!isCapping) {
      held.stopExact = (): Promise<boolean> => Promise.resolve(false);
    }
    const killed = world.seats.kill(seat.seat);
    await until(() => world.stampOf(seat.episode)?.reason === stamp);
    held.exit(NATURAL_EXIT);
    await killed;
    await until(() => exitsHeard(watched).length === 1);
    expect(world.stampOf(seat.episode)?.reason, reason).toBe(reason);
    expect(exitsHeard(watched), reason).toEqual([NATURAL_EXIT]);
  }
});
