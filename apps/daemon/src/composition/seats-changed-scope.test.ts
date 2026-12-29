import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { HUNG_UP } from "#features/seats/terminal-holder-terminals.memory.ts";
import { LEFT_BEHIND, MANY_LOOKS, move, movedPipe } from "./_changed-scope-world.ts";
import { CALLER_PID, lookOnce, looks, SEAT } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, spawnRequest, until } from "./_seat-world.ts";
import { episodeOf, KILL_EXIT, NATURAL_EXIT, scopeOf } from "./_seats-fixtures.ts";

/*
 * A seat whose program moved to another scope while it runs, over the real seat service wired as the daemon root wires
 * it (`_seat-world.ts`) and a host in memory. The program keeps its pid, so it is still the seat's leader: the seat runs
 * until that program ends, says that it changed scope, and a kill of the seat ends the program where it is.
 */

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
      expect(exits(), end).toEqual([UNOBSERVED_EXIT]);
    }
  });

  test("keeps its name and its slot when a spawn asks for either", async () => {
    const { world, exits } = await movedPipe();
    const named = await world.seats.spawn(spawnRequest(SEAT));
    const other = await world.seats.spawn(spawnRequest("lab-2"));
    expect(named.ok === false && named.error.kind).toBe("alreadyLive");
    expect(other.ok === false && other.error.kind).toBe("capacityExhausted");
    expect(world.seats.isAlive(SEAT)).toBe(true);
    expect(exits()).toEqual([]);
  });

  test("gives its name and its slot once that program is gone, unheard", async () => {
    for (const asked of [SEAT, "lab-2"]) {
      const { world, exits } = await movedPipe();
      world.pids.end(CALLER_PID);
      await world.spawned(spawnRequest(asked));
      expect(exits(), asked).toEqual([UNOBSERVED_EXIT]);
    }
  });
});

describe("a kill of a pipe seat whose program moved to another scope", () => {
  test("ends the program where it is, as killed with the exit its launcher reports, whatever stayed in its scope", async () => {
    for (const leftBehind of LEFT_BEHIND) {
      const { world, lives, pipe, exits, report } = await movedPipe({ leftBehind });
      expect((await world.seats.killEpisode(episodeOf(pipe.spawned))).isStopped, leftBehind).toBe(true);
      expect(lives.lifeOf(CALLER_PID).kind, leftBehind).toBe("absent");
      expect(world.scopes.running, leftBehind).toEqual([]);
      expect(exits(), leftBehind).toEqual([]);
      expect(report(HUNG_UP), leftBehind).toBe(true);
      await until(() => exits().length === 1);
      expect(exits(), leftBehind).toEqual([HUNG_UP]);
      expect(world.stampOf(pipe.spawned.episode)?.reason, leftBehind).toBe("killed");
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

describe("a terminal seat whose program moved to another scope", () => {
  test("keeps its slot, says that it changed scope, and is ended by a kill, whatever stayed in its scope", async () => {
    for (const leftBehind of LEFT_BEHIND) {
      const world = createSeatWorld({ isCapping: true, maxSeats: 1, lives: createProcessSignalsMemory() });
      const seat = await world.spawned(spawnRequest("lab-1"));
      expect(world.seats.hasChangedScope(seat.seat), leftBehind).toBe(false);
      const watched = world.watch(seat.seat);
      await move(world, scopeOf(world, seat), leftBehind);
      expect((await world.seats.spawn(spawnRequest("lab-2"))).ok, leftBehind).toBe(false);
      expect(world.seats.hasChangedScope(seat.seat), leftBehind).toBe(true);
      await world.seats.kill(seat.seat);
      expect(exitsHeard(watched), leftBehind).toEqual([KILL_EXIT]);
      expect(world.stampOf(seat.episode)?.reason, leftBehind).toBe("killed");
    }
  });
});
