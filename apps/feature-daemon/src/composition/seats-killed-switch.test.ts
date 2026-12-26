import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { PIPE_REPLACE_GRACE_MS } from "#features/seats/seat-pipe-process.service.ts";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import { CALLER_PID, looks, SEAT, settle } from "./_pipe-seat-world.ts";
import { createSeatWorld, type SeatWorld, spawnRequest } from "./_seat-world.ts";
import { episodeOf, runStopRetries, STOP_ATTEMPT_LIMIT, STUCK_SCOPE_HEAL_MS } from "./_seats-fixtures.ts";
import { BACK_PID, betweenPrograms, holdStop, NEXT_PID, type Switching } from "./_switching-pipe-world.ts";

/*
 * A pipe seat killed, or asked for by another spawn, while its launcher switches its program. A kill ends the seat's
 * program and cannot reach the launcher, which starts the next one all the same: that one ends too, whether the daemon
 * still holds the seat or its name is another seat's by then. A seat nobody killed keeps its name and its slot meanwhile.
 */

const HUNG_UP = { code: undefined, signal: "SIGHUP" };
/** A process the program of a switch starts. */
const CHILD_PID: number = NEXT_PID + 1;

/** The seat is killed and another takes its name at once, as the program it had is proven ended by then. */
async function killedAndTaken({ world }: Switching): Promise<void> {
  await world.seats.kill(SEAT);
  await world.spawned(spawnRequest(SEAT));
}

/** How the seat's end is recorded once its launcher has reported that its last program hung up. */
async function recordedEnd(seat: Switching): Promise<string | undefined> {
  seat.report({ kind: "exited", exit: HUNG_UP });
  await settle();
  return seat.world.stampOf(seat.pipe.spawned.episode)?.reason;
}

/** The warnings the log has of programs that may run on. */
function toldLeftovers({ logger }: SeatWorld): readonly unknown[] {
  return logger
    .lines()
    .filter((line) => line.message === "a program started for a killed pipe seat may still run")
    .map((line) => line.fields?.pid);
}

describe("a pipe seat killed while its launcher switches its program", () => {
  test("ends the program the launcher starts next, and ends as killed once the launcher reports that end", async () => {
    // The launcher frees the scope itself before it starts the next program, so the kill's own stop may find none.
    for (const isScopeFreed of [false, true]) {
      const seat = await betweenPrograms();
      const { world, pipe } = seat;
      if (isScopeFreed) {
        await world.scopes.stop(pipe.scope);
      }
      expect((await world.seats.kill(SEAT)).ok).toBe(true);
      expect((await seat.starts(NEXT_PID)).ok).toBe(true);
      expect(seat.isRunning(NEXT_PID)).toBe(false);
      expect(seat.exits()).toEqual([]);
      expect(seat.report({ kind: "exited", exit: HUNG_UP }).ok).toBe(true);
      await settle();
      expect(seat.exits()).toEqual([HUNG_UP]);
      expect(world.seats.summary(SEAT)).toBeUndefined();
      expect(world.stampOf(pipe.spawned.episode)?.reason).toBe("killed");
    }
  });

  test("ends the program its launcher started with no connection once it registers that one, wherever it runs", async () => {
    for (const isMoved of [false, true]) {
      const seat = await betweenPrograms();
      await seat.world.seats.kill(SEAT);
      if (isMoved) {
        seat.world.scopes.loseLeader(seat.pipe.scope);
      }
      expect((await seat.registers(NEXT_PID)).ok, String(isMoved)).toBe(true);
      expect(seat.isRunning(NEXT_PID), String(isMoved)).toBe(false);
    }
  });

  test("ends the program the launcher goes back to when the kill ended the one it switched to", async () => {
    const seat = await betweenPrograms();
    await seat.starts(NEXT_PID);
    await seat.world.seats.kill(SEAT);
    expect(seat.isRunning(NEXT_PID)).toBe(false);
    seat.leaves(NEXT_PID);
    await seat.starts(BACK_PID);
    expect(seat.isRunning(BACK_PID)).toBe(false);
  });

  test("holds its name and slot, stuck, while the next program cannot be ended, and frees them once it ends", async () => {
    const seat = await betweenPrograms();
    const { world, lives } = seat;
    await world.seats.kill(SEAT);
    await seat.startsUnendable(NEXT_PID);
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    expect(seat.exits()).toEqual([UNOBSERVED_EXIT]);
    expect((await world.seats.spawn(spawnRequest(SEAT))).ok).toBe(false);
    lives.end(NEXT_PID);
    world.clock.advance(STUCK_SCOPE_HEAL_MS);
    await settle();
    await world.spawned(spawnRequest(SEAT));
  });
});

describe("a killed pipe seat whose name another seat has by the time its launcher starts a program", () => {
  test("has that program ended with all in its scope and its report refused, and the next seat runs on", async () => {
    const seat = await betweenPrograms();
    const { world, pipe } = seat;
    await killedAndTaken(seat);
    const taken = world.seats.summary(SEAT);
    expect((await seat.starts(NEXT_PID)).ok).toBe(false);
    expect(seat.isRunning(NEXT_PID)).toBe(false);
    expect(world.scopes.running).not.toContain(pipe.scope);
    // Reported once more, with the program ended by now.
    expect(seat.report({ kind: "replaced", pid: NEXT_PID }).ok).toBe(false);
    await settle();
    expect(world.seats.summary(SEAT)).toEqual(taken);
    expect(world.seats.isAlive(SEAT)).toBe(true);
    expect(toldLeftovers(world)).toEqual([]);
  });

  test("has the program its launcher goes back to ended", async () => {
    const seat = await betweenPrograms();
    await seat.starts(NEXT_PID);
    await killedAndTaken(seat);
    expect(seat.leaves(NEXT_PID).ok).toBe(false);
    expect((await seat.starts(BACK_PID)).ok).toBe(false);
    expect(seat.isRunning(BACK_PID)).toBe(false);
  });

  test("is not registered again with the program its launcher started while it had no connection", async () => {
    const seat = await betweenPrograms();
    const { seats } = seat.world;
    await seats.kill(SEAT);
    // Another seat takes the slot, so the name itself is free.
    await seat.world.spawned(spawnRequest("eli-2"));
    expect((await seat.registers(NEXT_PID)).ok).toBe(false);
    expect(seat.world.logger.lines().map(({ fields }) => fields?.kind)).toContain("adoptKilled");
    expect(seat.isRunning(NEXT_PID)).toBe(false);
    expect(seats.summary(SEAT)).toBeUndefined();
  });

  test("has the log tell a program that cannot be ended, and one whose scope cannot be stopped", async () => {
    const unendable = await betweenPrograms();
    await killedAndTaken(unendable);
    await unendable.startsUnendable(NEXT_PID);
    expect(toldLeftovers(unendable.world)).toEqual([NEXT_PID]);
    const unstoppable = await betweenPrograms();
    await killedAndTaken(unstoppable);
    unstoppable.world.scopes.failNextStops(1);
    await unstoppable.starts(NEXT_PID);
    expect(toldLeftovers(unstoppable.world)).toEqual([NEXT_PID]);
  });
});

test("a killed pipe seat in no scope has the program its launcher starts next killed as well", async () => {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ lives });
  const launch = world.seats.pipes.launch();
  const spawning = world.seats.spawn(spawnRequest(SEAT), { external: launch.external });
  const { token } = await launch.planned;
  world.pids.run(CALLER_PID);
  world.seats.pipes.report(SEAT, { token, event: { kind: "started", pid: CALLER_PID } });
  await spawning;
  world.seats.pipes.report(SEAT, { token, event: { kind: "replacing" } });
  world.pids.end(CALLER_PID);
  await world.seats.kill(SEAT);
  world.pids.run(NEXT_PID);
  world.seats.pipes.report(SEAT, { token, event: { kind: "replaced", pid: NEXT_PID } });
  await settle();
  expect(lives.lifeOf(NEXT_PID).kind).toBe("absent");
});

test("a killed pipe seat is told as stopping to the fleet while its launcher's next program has yet to end", async () => {
  const seat = await betweenPrograms();
  const { clock, seatChanges, seats } = seat.world;
  const observer = createFleetObserver("epoch-1", { now: () => clock.now(), ledger: () => undefined });
  seatChanges.subscribe(observer.fact);
  await seats.kill(SEAT);
  await seat.startsUnendable(NEXT_PID);
  const row = seats.summary(SEAT);
  expect(row?.pid).toBe(NEXT_PID);
  expect(row && observer.describe(row).process).toBe("stopping");
});

describe("a killed pipe seat whose launcher starts a program before the kill's own stop has answered", () => {
  test("ends that program, and ends as killed whether that stop ended it or the one after", async () => {
    for (const finds of [undefined, NEXT_PID]) {
      const seat = await betweenPrograms();
      const { world, pipe } = seat;
      const stop = holdStop(world, { finds });
      const stopping = world.seats.killEpisode(episodeOf(pipe.spawned));
      await seat.starts(NEXT_PID);
      await stop.answer();
      expect((await stopping).isStopped, String(finds)).toBe(true);
      expect(seat.isRunning(NEXT_PID), String(finds)).toBe(false);
      expect(await recordedEnd(seat), String(finds)).toBe("killed");
    }
  });

  test("ends it too where that stop is still at the program before, which had left the scope", async () => {
    const seat = await betweenPrograms();
    const { world } = seat;
    await seat.starts(NEXT_PID);
    world.scopes.loseLeader(seat.pipe.scope);
    seat.report({ kind: "replacing" });
    // The scope's stop leaves that program, which is ended by itself, and the scope is then stopped once more.
    const stop = holdStop(world, { nth: 2 });
    const killed = world.seats.kill(SEAT);
    await settle();
    expect(seat.isRunning(NEXT_PID)).toBe(false);
    await seat.starts(BACK_PID);
    await stop.answer();
    await killed;
    expect(seat.isRunning(BACK_PID)).toBe(false);
    expect(await recordedEnd(seat)).toBe("killed");
  });
});

describe("a killed pipe seat whose program is found ended while its scope is being stopped", () => {
  test("ends the next program too, and holds its name until it has", async () => {
    const seat = await betweenPrograms();
    const { world, pipe } = seat;
    const stop = holdStop(world);
    const killed = world.seats.kill(SEAT);
    // A spawn at the ceiling finds that end.
    expect((await world.seats.spawn(spawnRequest("eli-2"))).ok).toBe(false);
    await seat.starts(NEXT_PID);
    world.scopes.failNextStops(1);
    await stop.answer();
    await killed;
    const again = world.seats.spawn(spawnRequest(SEAT));
    await runStopRetries(world, 2);
    expect((await again).ok).toBe(true);
    expect(seat.isRunning(NEXT_PID)).toBe(false);
    expect(world.scopes.running).not.toContain(pipe.scope);
    expect(world.stampOf(pipe.spawned.episode)?.reason).toBe("killed");
  });

  test("ends what the next program started too, though both have left the scope", async () => {
    const seat = await betweenPrograms();
    const { world, pipe } = seat;
    const stop = holdStop(world);
    const killed = world.seats.kill(SEAT);
    await world.seats.spawn(spawnRequest("eli-2"));
    await seat.starts(NEXT_PID);
    world.pids.run(CHILD_PID, NEXT_PID);
    world.scopes.loseLeader(pipe.scope);
    await stop.answer();
    await killed;
    expect([NEXT_PID, CHILD_PID].filter(seat.isRunning)).toEqual([]);
    expect(world.seats.summary(SEAT)).toBeUndefined();
  });

  test("ends it too when the kill came only then, and it is registered before that stop answers or after", async () => {
    for (const isBefore of [true, false]) {
      const seat = await betweenPrograms({ isConnected: false });
      const { world } = seat;
      const stop = holdStop(world);
      await looks(world, 1);
      expect((await world.seats.kill(SEAT)).ok, String(isBefore)).toBe(true);
      if (isBefore) {
        await seat.registers(NEXT_PID);
      }
      await stop.answer();
      if (!isBefore) {
        await seat.registers(NEXT_PID);
      }
      expect(seat.isRunning(NEXT_PID), String(isBefore)).toBe(false);
      expect(world.seats.summary(SEAT), String(isBefore)).toBeUndefined();
    }
  });
});

describe("a live pipe seat whose launcher switches its program", () => {
  test("keeps its name and its slot against a spawn that asks for either, and runs on with the next program", async () => {
    for (const asked of [SEAT, "eli-2"]) {
      const seat = await betweenPrograms();
      expect((await seat.world.seats.spawn(spawnRequest(asked))).ok, asked).toBe(false);
      expect(seat.exits(), asked).toEqual([]);
      expect((await seat.starts(NEXT_PID)).ok, asked).toBe(true);
      expect(seat.world.seats.summary(SEAT), asked).toMatchObject({ pid: NEXT_PID, hasExited: false });
      expect(seat.isRunning(NEXT_PID), asked).toBe(true);
    }
  });

  test("ends by the program it had once the next is not started in time, and that one then runs on without it", async () => {
    const seat = await betweenPrograms();
    const { world } = seat;
    world.clock.advance(PIPE_REPLACE_GRACE_MS);
    await looks(world, 1);
    expect((await world.seats.spawn(spawnRequest(SEAT))).ok).toBe(true);
    expect((await seat.starts(NEXT_PID)).ok).toBe(false);
    expect(seat.isRunning(NEXT_PID)).toBe(true);
  });

  test("is not taken for a killed one where it was only found ended, so its launcher can register it again", async () => {
    const seat = await betweenPrograms({ isConnected: false });
    const stop = holdStop(seat.world);
    await looks(seat.world, 1);
    await seat.registers(NEXT_PID);
    await stop.answer();
    expect((await seat.registers(BACK_PID)).ok).toBe(true);
    expect(seat.isRunning(BACK_PID)).toBe(true);
  });
});
