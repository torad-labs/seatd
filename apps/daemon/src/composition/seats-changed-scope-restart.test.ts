import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import {
  LEFT_BEHIND,
  MANY_LOOKS,
  movedPipe,
  nextDaemonOver,
  registeredWithNext,
} from "./_changed-scope-world.ts";
import { CALLER_PID, lookOnce, looks, registeredWith, SEAT } from "./_pipe-seat-world.ts";
import { spawnRequest, until } from "./_seat-world.ts";
import { NATURAL_EXIT } from "./_seats-fixtures.ts";

/*
 * A pipe seat whose program moved to another scope, registered with the next daemon by its launcher, over the real seat
 * service wired as the daemon root wires it (`_seat-world.ts`) and a host in memory. The program is nowhere in the scope
 * its launcher names, so it is known by its pid and the start an earlier daemon stored for the seat's process.
 */

const SWITCHED_PID = 7200;
const RENAMED = seatNamed("desk-reviews");

describe("a moved pipe seat its launcher registers with the next daemon", () => {
  test("is taken as the same program, still said to have changed scope, and ends with the exit reported there", async () => {
    const { world, pipe } = await movedPipe();
    const { next, spawned } = await registeredWithNext(world, pipe);
    await looks(next, MANY_LOOKS);
    expect(next.seats.isAlive(SEAT)).toBe(true);
    expect(next.seats.hasChangedScope(SEAT)).toBe(true);
    const event = { kind: "exited", exit: NATURAL_EXIT } as const;
    expect(next.seats.pipes.report(SEAT, { token: pipe.plan.token, event }).ok).toBe(true);
    await until(() => next.stampOf(spawned.episode) !== undefined);
    expect(next.stampOf(spawned.episode)).toMatchObject({ reason: "natural", exit: NATURAL_EXIT });
  });

  test("is refused when another process has the program's pid by then", async () => {
    const { world, pipe } = await movedPipe();
    const next = await nextDaemonOver(world, pipe);
    next.pids.end(CALLER_PID);
    next.pids.run(CALLER_PID);
    await expect(registeredWith(next, { ...pipe, pid: CALLER_PID })).rejects.toThrow("does not run in");
  });

  test("is taken by the program a model switch left it with", async () => {
    const { world, pipe } = await movedPipe();
    world.pids.end(CALLER_PID);
    world.pids.run(SWITCHED_PID);
    const event = { kind: "replaced", pid: SWITCHED_PID } as const;
    expect(world.seats.pipes.report(SEAT, { token: pipe.plan.token, event }).ok).toBe(true);
    const { next } = await registeredWithNext(world, pipe, SWITCHED_PID);
    expect(next.seats.summary(SEAT)?.pid).toBe(SWITCHED_PID);
    expect(next.seats.hasChangedScope(SEAT)).toBe(true);
  });

  test("is taken by each later daemon while its program runs as another user, and ends with it", async () => {
    const { world, lives, pipe } = await movedPipe();
    lives.disown(CALLER_PID);
    const second = await registeredWithNext(world, pipe);
    const { next } = await registeredWithNext(second.next, pipe);
    await looks(next, MANY_LOOKS);
    expect(next.seats.isAlive(SEAT)).toBe(true);
    expect(next.seats.hasChangedScope(SEAT)).toBe(true);
    lives.end(CALLER_PID);
    lives.run(CALLER_PID);
    await lookOnce(next);
    expect(next.seats.isAlive(SEAT)).toBe(false);
  });
});

describe("what a moved pipe seat had, once its launcher registers it with the next daemon", () => {
  test("is its slot again, though the fleet has only the one", async () => {
    for (const leftBehind of LEFT_BEHIND) {
      const { world, pipe } = await movedPipe({ leftBehind });
      const next = await nextDaemonOver(world, pipe, leftBehind);
      await registeredWith(next, { ...pipe, pid: CALLER_PID });
      expect((await next.seats.spawn(spawnRequest("lab-2"))).ok, leftBehind).toBe(false);
      expect(next.seats.liveCount(), leftBehind).toBe(1);
    }
  });

  test("is its slot, which what stayed in its scope holds until then", async () => {
    const { world, pipe } = await movedPipe({ leftBehind: "something" });
    const next = await nextDaemonOver(world, pipe, "something");
    expect((await next.seats.spawn(spawnRequest("lab-2"))).ok).toBe(false);
    await registeredWith(next, { ...pipe, pid: CALLER_PID });
    expect(next.seats.isAlive(SEAT)).toBe(true);
  });

  test("is the name it was given", async () => {
    const { world, pipe } = await movedPipe();
    expect(world.seats.rename(SEAT, RENAMED).ok).toBe(true);
    const { next } = await registeredWithNext(world, pipe);
    expect(next.seats.seatOf(RENAMED)).toBe(SEAT);
  });
});
