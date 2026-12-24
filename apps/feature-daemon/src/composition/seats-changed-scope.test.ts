import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import type { SeatExit } from "#features/seats/seat.types.ts";
import {
  CALLER_PID,
  HOLDING,
  lookOnce,
  looks,
  type Planned,
  RESTART,
  registeredWith,
  restartedOver,
  SEAT,
  started,
} from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { episodeOf, KILL_EXIT, NATURAL_EXIT, scopeOf } from "./_seats-fixtures.ts";

/*
 * A seat whose program moved to another scope while it runs, as `systemd-run --user --scope` moves the program it
 * becomes, over the real seat service wired as the daemon root wires it (`_seat-world.ts`) and a host in memory. The
 * program keeps its pid, so it is still the seat's leader: the seat runs until that program ends, says that it changed
 * scope, and a kill of the seat ends the program where it is.
 */

/** Looks enough to have ended a leader never seen in its scope, when there was a time limit on that. */
const MANY_LOOKS = 20;
const UNREPORTED = { code: undefined, signal: undefined };
const HUNG_UP = { code: undefined, signal: "SIGHUP" } as const;

/** What stayed in the scope the program left: nothing, so the host collected the scope, or something it started. */
const LEFT_BEHIND = ["nothing", "something"] as const;

type LeftBehind = (typeof LEFT_BEHIND)[number];

/** A pipe seat whose program moved, the host it runs on, and its launcher's connection. */
interface Moved {
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly pipe: Planned & { readonly spawned: SpawnedSeat };
  readonly launcher: AbortController;
  exits(): ReturnType<typeof exitsHeard>;
  /** The launcher reports how the program ended; whether the daemon took it. */
  report(exit: SeatExit): boolean;
}

/** The seat's program leaves its scope, which the host collects once nothing is left in it. */
async function move(world: SeatWorld, scope: Planned["scope"], leftBehind: LeftBehind): Promise<void> {
  world.scopes.loseLeader(scope);
  if (leftBehind === "nothing") {
    await world.scopes.stop(scope);
  }
}

async function movedPipe(leftBehind: LeftBehind = "nothing"): Promise<Moved> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ isCapping: true, holding: HOLDING, maxSeats: 1, lives });
  const launcher = new AbortController();
  const pipe = await started(world, { connectionLost: launcher.signal });
  const watched = world.watch(SEAT);
  await lookOnce(world);
  await move(world, pipe.scope, leftBehind);
  return {
    world,
    lives,
    pipe,
    launcher,
    exits: () => exitsHeard(watched),
    report: (exit: SeatExit): boolean =>
      world.seats.pipes.report(SEAT, { token: pipe.plan.token, event: { kind: "exited", exit } }).ok,
  };
}

describe("a pipe seat whose program moved to another scope", () => {
  test("runs on, said to have changed scope, until its launcher reports the program's exit, which is recorded", async () => {
    const { world, pipe, exits, report } = await movedPipe();
    await looks(world, MANY_LOOKS);
    expect(world.seats.isAlive(SEAT)).toBe(true);
    expect(world.seats.hasChangedScope(SEAT)).toBe(true);
    expect(report(NATURAL_EXIT)).toBe(true);
    await until(() => exits().length === 1);
    expect(exits()).toEqual([NATURAL_EXIT]);
    expect(world.stampOf(pipe.spawned.episode)).toMatchObject({ reason: "natural", exit: NATURAL_EXIT });
  });

  test("runs on without its launcher until that program is gone, though another process then has its pid", async () => {
    for (const end of ["ended", "reused"]) {
      const { world, launcher, exits } = await movedPipe();
      launcher.abort();
      await looks(world, MANY_LOOKS);
      expect(world.seats.isAlive(SEAT), end).toBe(true);
      world.pids.end(CALLER_PID);
      if (end === "reused") {
        world.pids.run(CALLER_PID);
      }
      await lookOnce(world);
      expect(exits(), end).toEqual([UNREPORTED]);
    }
  });

  test("keeps its name and its slot when a spawn asks for either", async () => {
    const { world, exits } = await movedPipe();
    const named = await world.seats.spawn(spawnRequest(SEAT));
    const other = await world.seats.spawn(spawnRequest("eli-2"));
    expect(named.ok === false && named.error.kind).toBe("alreadyLive");
    expect(other.ok === false && other.error.kind).toBe("capacityExhausted");
    expect(world.seats.isAlive(SEAT)).toBe(true);
    expect(exits()).toEqual([]);
  });

  test("gives its name and its slot once that program is gone, unheard", async () => {
    for (const asked of [SEAT, "eli-2"]) {
      const { world, exits } = await movedPipe();
      world.pids.end(CALLER_PID);
      await world.spawned(spawnRequest(asked));
      expect(exits(), asked).toEqual([UNREPORTED]);
    }
  });
});

describe("a kill of a pipe seat whose program moved to another scope", () => {
  test("ends the program where it is, as killed with the exit its launcher reports, whatever stayed in its scope", async () => {
    for (const leftBehind of LEFT_BEHIND) {
      const { world, lives, pipe, exits, report } = await movedPipe(leftBehind);
      const killed = world.seats.killEpisode(episodeOf(pipe.spawned));
      await until(() => lives.lifeOf(CALLER_PID).kind === "absent");
      expect(exits(), leftBehind).toEqual([]);
      expect(report(HUNG_UP), leftBehind).toBe(true);
      expect((await killed).isStopped, leftBehind).toBe(true);
      expect(exits(), leftBehind).toEqual([HUNG_UP]);
      expect(world.stampOf(pipe.spawned.episode)?.reason, leftBehind).toBe("killed");
      expect(world.scopes.running, leftBehind).toEqual([]);
    }
  });

  test("sends nothing to a later process that has the program's pid", async () => {
    const { world, lives } = await movedPipe();
    world.pids.end(CALLER_PID);
    const stranger = lives.run(CALLER_PID);
    await world.seats.kill(SEAT);
    expect(lives.sent).toEqual([]);
    expect(lives.presenceOf(stranger)).toBe("alive");
  });
});

describe("a moved pipe seat its launcher registers with the next daemon", () => {
  test("is taken as the same program, still said to have changed scope", async () => {
    const { world, pipe } = await movedPipe();
    const next = await restartedOver(world, RESTART);
    next.scopes.loseLeader(pipe.scope);
    const again = await registeredWith(next, { ...pipe, pid: CALLER_PID });
    await looks(next, MANY_LOOKS);
    expect(next.seats.isAlive(SEAT)).toBe(true);
    expect(next.seats.hasChangedScope(SEAT)).toBe(true);
    const event = { kind: "exited", exit: NATURAL_EXIT } as const;
    expect(next.seats.pipes.report(SEAT, { token: pipe.plan.token, event }).ok).toBe(true);
    await until(() => next.stampOf(again.spawned.episode) !== undefined);
    expect(next.stampOf(again.spawned.episode)).toMatchObject({ reason: "natural", exit: NATURAL_EXIT });
  });

  test("is refused when another process has the program's pid by then", async () => {
    const { world, pipe } = await movedPipe();
    const next = await restartedOver(world, RESTART);
    next.scopes.loseLeader(pipe.scope);
    next.pids.end(CALLER_PID);
    next.pids.run(CALLER_PID);
    await expect(registeredWith(next, { ...pipe, pid: CALLER_PID })).rejects.toThrow("does not run in");
  });
});

describe("a terminal seat whose program moved to another scope", () => {
  test("keeps its slot, says that it changed scope, and is ended by a kill, whatever stayed in its scope", async () => {
    for (const leftBehind of LEFT_BEHIND) {
      const world = createSeatWorld({ isCapping: true, maxSeats: 1, lives: createProcessSignalsMemory() });
      const seat = await world.spawned(spawnRequest("eli-1"));
      expect(world.seats.hasChangedScope(seat.seat), leftBehind).toBe(false);
      const watched = world.watch(seat.seat);
      await move(world, scopeOf(world, seat), leftBehind);
      expect((await world.seats.spawn(spawnRequest("eli-2"))).ok, leftBehind).toBe(false);
      expect(world.seats.hasChangedScope(seat.seat), leftBehind).toBe(true);
      await world.seats.kill(seat.seat);
      expect(exitsHeard(watched), leftBehind).toEqual([KILL_EXIT]);
      expect(world.stampOf(seat.episode)?.reason, leftBehind).toBe("killed");
    }
  });
});
