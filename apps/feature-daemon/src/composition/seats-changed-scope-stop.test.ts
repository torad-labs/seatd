import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { type Moved, move, movedPipe } from "./_changed-scope-world.ts";
import { CALLER_PID, SEAT, settle, started } from "./_pipe-seat-world.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import {
  episodeOf,
  NATURAL_EXIT,
  runStopRetries,
  STOP_ATTEMPT_LIMIT,
  STUCK_SCOPE_HEAL_MS,
  scopeOf,
} from "./_seats-fixtures.ts";

/*
 * Stops of a seat whose program moved to another scope that meet more than a program to end: one the daemon cannot end,
 * one its launcher is replacing or that is still on the move, and one that started another seat's program. Over the real
 * seat service wired as the daemon root wires it (`_seat-world.ts`) and a host in memory.
 */

const OTHER_SEAT = seatNamed("desk-2");
const OWN_CHILD_PID = 7101;
const OTHER_LAUNCHER_PID = 7102;
const OTHER_PID = 7200;
const OTHER_CHILD_PID = 7201;

/**
 * Why the daemon cannot end a program. It sends nothing to one of no known start, whose pid may be another process's now,
 * nor to one the host's process table hides, whose stop finds no process.
 */
const UNENDABLE = ["another user's", "of no known start", "hidden"] as const;

/** A moved pipe seat whose program the daemon cannot end. */
async function unendable(why: (typeof UNENDABLE)[number]): Promise<Moved> {
  const moved = await movedPipe({ isStartUnread: why === "of no known start" });
  if (why === "another user's") {
    moved.lives.disown(CALLER_PID);
  }
  if (why === "hidden") {
    moved.lives.hide(CALLER_PID);
  }
  return moved;
}

/** A stuck seat's next background try to end what it left, run to its end. */
async function healOnce(world: SeatWorld): Promise<void> {
  world.clock.advance(STUCK_SCOPE_HEAL_MS);
  await settle();
}

describe("a kill of a moved program the daemon cannot end", () => {
  test("is answered, and leaves the seat stuck after its retries, with its name and slot until the program ends", async () => {
    for (const why of UNENDABLE) {
      const { world, lives, pipe, exits } = await unendable(why);
      expect((await world.seats.killEpisode(episodeOf(pipe.spawned))).isStopped, why).toBe(false);
      await runStopRetries(world, STOP_ATTEMPT_LIMIT);
      await until(() => exits().length === 1);
      expect(exits(), why).toEqual([UNOBSERVED_EXIT]);
      await healOnce(world);
      // Each spawn asks the host which scopes still run, and the seat's is gone.
      for (const asked of [SEAT, "eli-2"]) {
        expect((await world.seats.spawn(spawnRequest(asked))).ok, `${why}, ${asked}`).toBe(false);
      }
      expect(world.seats.liveCount(), why).toBe(1);
      expect(lives.sent, why).toEqual([]);

      lives.end(CALLER_PID);
      await healOnce(world);
      expect(world.seats.liveCount(), why).toBe(0);
      await world.spawned(spawnRequest(SEAT));
    }
  });

  test("ends the seat with the program's own exit when it ends before the retries run out", async () => {
    const { world, lives, pipe, report, exits } = await unendable("another user's");
    await world.seats.kill(SEAT);
    lives.end(CALLER_PID);
    expect(report(NATURAL_EXIT)).toBe(true);
    await runStopRetries(world, 2);
    await until(() => exits().length === 1);
    expect(exits()).toEqual([NATURAL_EXIT]);
    expect(world.seats.liveCount()).toBe(0);
    expect(world.stampOf(pipe.spawned.episode)?.reason).toBe("natural");
  });
});

describe("a stop of a seat whose program is on the move", () => {
  test("is answered while the launcher replaces the program, which it ends", async () => {
    const { world, lives, pipe } = await movedPipe();
    const event = { kind: "replacing" } as const;
    expect(world.seats.pipes.report(SEAT, { token: pipe.plan.token, event }).ok).toBe(true);
    expect((await world.seats.killEpisode(episodeOf(pipe.spawned))).isStopped).toBe(true);
    expect(lives.lifeOf(CALLER_PID).kind).toBe("absent");
  });

  test("ends a program that entered its scope as the first stop found none, and left it before the second", async () => {
    const lives = createProcessSignalsMemory();
    const world = createSeatWorld({ isCapping: true, lives });
    const { scope } = await started(world);
    world.scopes.holdLeaderEntering(scope);
    world.scopes.enterAtNextStop(scope);
    const { stop } = world.scopes;
    world.scopes.stop = (asked: ScopeName, leader?: number): Promise<ScopeStopOutcome> => {
      if (world.scopes.stops.length === 1) {
        world.scopes.loseLeader(scope);
      }
      return stop(asked, leader);
    };
    await world.seats.kill(SEAT);
    expect(lives.lifeOf(CALLER_PID).kind).toBe("absent");
  });
});

test("a kill of a moved program ends what it started but another seat's program, and what that one started", async () => {
  const { world, lives } = await movedPipe({ maxSeats: 2 });
  world.pids.run(OWN_CHILD_PID, CALLER_PID);
  world.pids.run(OTHER_LAUNCHER_PID, CALLER_PID);
  await started(world, { seat: OTHER_SEAT, pid: OTHER_PID, parent: OTHER_LAUNCHER_PID });
  world.pids.run(OTHER_CHILD_PID, OTHER_PID);

  await world.seats.kill(SEAT);

  const all = [CALLER_PID, OWN_CHILD_PID, OTHER_LAUNCHER_PID, OTHER_PID, OTHER_CHILD_PID];
  expect(all.filter((pid) => lives.lifeOf(pid).kind === "known")).toEqual([OTHER_PID, OTHER_CHILD_PID]);
  expect(world.seats.isAlive(OTHER_SEAT)).toBe(true);
});

/** A terminal seat neither its scope's stop nor its terminal's kill ended, so it is stuck with its program running. */
async function stuckTerminal(): Promise<{
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly seat: SpawnedSeat;
}> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ isCapping: true, maxSeats: 1, lives });
  const seat = await world.spawned(spawnRequest("eli-1"));
  const watched = world.watch(seat.seat);
  world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);
  world.processOf(seat).stopExact = (): Promise<boolean> => Promise.resolve(false);
  await world.seats.kill(seat.seat);
  await runStopRetries(world, STOP_ATTEMPT_LIMIT);
  await until(() => exitsHeard(watched).length === 1);
  return { world, lives, seat };
}

describe("the later tries of a stuck terminal seat", () => {
  test("kill its program where it moved to, which frees the seat", async () => {
    const { world, lives, seat } = await stuckTerminal();
    await move(world, scopeOf(world, seat), "nothing");
    expect(lives.lifeOf(seat.pid).kind).toBe("known");
    await healOnce(world);
    expect(lives.lifeOf(seat.pid).kind).toBe("absent");
    expect(world.seats.liveCount()).toBe(0);
  });

  test("leave alone another process that has its program's pid by then", async () => {
    const { world, lives, seat } = await stuckTerminal();
    lives.end(seat.pid);
    const stranger = lives.run(seat.pid);
    await healOnce(world);
    expect(lives.presenceOf(stranger)).toBe("alive");
    expect(world.seats.liveCount()).toBe(0);
  });
});
