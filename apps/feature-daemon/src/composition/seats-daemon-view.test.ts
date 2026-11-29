import { describe, expect, test } from "bun:test";
import type { MemoryObserver } from "#features/events/seat-observer.memory.ts";
import { HOLDER_ENDED_CAUSE } from "#features/seats/seat.types.ts";
import type { HoldingListener, SeatHolding } from "#features/seats/seat-holding.port.ts";
import { ok } from "#kernel/result.ts";
import { createSeatWorld, exitsHeard, seatNamed, spawnRequest, until } from "./_seat-world.ts";
import {
  DRAIN_DEADLINE_MS,
  KILL_EXIT,
  OLD_SCOPE,
  STOP_FAILURES_WITHOUT_END,
  STOP_RETRY_DELAY_MS,
  scopeOf,
} from "./_seats-fixtures.ts";

/*
 * What the daemon asks of the seat service as a whole, over the real seat service wired as the daemon
 * root wires it (`_seat-world.ts`): recovering the episodes a crashed run left open, draining at
 * shutdown, scanning the scopes a previous run left, and the emergency stop of every seat.
 */

/** An episode a crashed run left in `seatd.db`, to which a test adds the time it started. */
const OLD_EPISODE = {
  seat: seatNamed("old-1"),
  label: undefined,
  provider: "/usr/bin/claude",
  pid: 1,
  scope: undefined,
  labels: {},
};

describe("recovering open episodes", () => {
  test("stamps every episode a crashed run left open, and only those", () => {
    const world = createSeatWorld();
    const crashed = world.episodes.open({ ...OLD_EPISODE, startedAt: 1 });
    const ended = world.episodes.open({ ...OLD_EPISODE, startedAt: 2 });
    world.episodes.stampTerminal(ended, { reason: "natural", at: 3, exit: undefined, cause: undefined });
    expect(world.seats.recoverOpenEpisodes({ isPreviousRunGraceful: false })).toBe(1);
    expect(world.stampOf(crashed)?.reason).toBe("faultTruncated");
    expect(world.stampOf(ended)?.reason).toBe("natural");
    expect(world.journalKinds()).toEqual(["episode_terminated"]);
  });

  test("after a graceful run, stamps each episode left open as ended with the terminal holder", () => {
    // A graceful run stamped every seat it ended, so an episode it left open was a seat it handed to the
    // holder, and one the holder did not hand back ended with it (20-terminal-holder.md section 6.2).
    const world = createSeatWorld();
    const handedOn = world.episodes.open({ ...OLD_EPISODE, startedAt: 1 });
    expect(world.seats.recoverOpenEpisodes({ isPreviousRunGraceful: true })).toBe(1);
    expect(world.stampOf(handedOn)).toMatchObject({
      reason: "faultTruncated",
      cause: HOLDER_ENDED_CAUSE,
    });
    expect(world.episodes.listOpen()).toHaveLength(0);
  });
});

describe("a completed leader awaiting scope cleanup at shutdown", () => {
  for (const stopping of ["daemon", "holder"] as const) {
    test(`${stopping} shutdown preserves the pending natural end and leaves no reboot candidate`, async () => {
      let listener: HoldingListener | undefined;
      const holding: SeatHolding = {
        listen: (next: HoldingListener): void => {
          listener = next;
        },
        takeOver: (): ReturnType<SeatHolding["takeOver"]> => Promise.resolve(ok([])),
        leave: (): void => undefined,
        checkpoint: (): void => undefined,
        detach: (): void => undefined,
      };
      const world = createSeatWorld({ isCapping: true, holding });
      world.scopes.failNextStops(1);
      const seat = await world.spawned(spawnRequest("completed"));
      world.processOf(seat).exit({ code: 0, signal: undefined });
      await until(() => world.scopes.stops.length === 1 && world.seats.list()[0]?.hasExited === true);
      let drained: Promise<{ readonly unsettled: number }> | undefined;
      if (stopping === "daemon") {
        drained = world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS, shouldEndSeats: true });
      } else {
        if (listener === undefined) {
          throw new Error("holder listener was not installed");
        }
        listener.stopping();
      }
      expect(world.stampOf(seat.episode)).toBeUndefined();
      world.clock.advance(STOP_RETRY_DELAY_MS);
      await until(() => world.stampOf(seat.episode) !== undefined);
      if (drained !== undefined) {
        await drained;
      }
      expect(world.stampOf(seat.episode)?.reason).toBe("natural");
      expect(world.episodes.listShutDownSince(0)).toEqual([]);
      expect(world.episodes.listRebootableSince(0)).toEqual([]);
    });
  }
});

describe("drain", () => {
  test("stamps every seat for shutdown, kills it, waits for it to settle and refuses new spawns", async () => {
    const world = createSeatWorld();
    const first = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const second = await world.spawned(spawnRequest("eli-2", { episodeLabel: "ep-2" }));
    const observers: MemoryObserver[] = [world.watch(first.seat), world.watch(second.seat)];
    expect(await world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS })).toEqual({ unsettled: 0 });
    expect([world.stampOf(first.episode)?.reason, world.stampOf(second.episode)?.reason]).toEqual([
      "daemonShutdown",
      "daemonShutdown",
    ]);
    expect(observers.map(exitsHeard)).toEqual([[KILL_EXIT], [KILL_EXIT]]);
    expect(world.seats.liveCount()).toBe(0);
    expect(await world.seats.spawn(spawnRequest("eli-3"))).toEqual({
      ok: false,
      error: { kind: "shuttingDown" },
    });
  });

  test("gives up at the deadline and reports the seats that never settled", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.failNextStops(STOP_FAILURES_WITHOUT_END);
    await world.spawned(spawnRequest("eli-1"));
    const drained = world.seats.drain({ deadlineMs: DRAIN_DEADLINE_MS });
    await until(() => world.scopes.stops.length === 1);
    world.clock.advance(DRAIN_DEADLINE_MS);
    expect(await drained).toEqual({ unsettled: 1 });
  });
});

describe("the daemon's foreign-scope scan and emergency stop", () => {
  test("a foreign-scope scan makes a survivor count against capacity at once", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    await world.spawned(spawnRequest("eli-1"));
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.seats.scanForeignScopes();
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
  });

  test("stampLiveSeats truncates live seats and leaves a settled natural exit alone", async () => {
    const world = createSeatWorld();
    const first = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const second = await world.spawned(spawnRequest("eli-2", { episodeLabel: "ep-2" }));
    const watched = world.watch(second.seat);
    world.processOf(second).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    world.seats.stampLiveSeats("faultTruncated");
    expect(world.stampOf(first.episode)?.reason).toBe("faultTruncated");
    expect(world.stampOf(second.episode)?.reason).toBe("natural");
  });

  test("killAllSeats signals every leader and stops every scope without waiting", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const attempt = world.processOf(seat);
    const scope = scopeOf(world, seat);
    world.seats.killAllSeats();
    expect(attempt.signals).toEqual(["SIGKILL"]);
    expect(world.scopes.stops).toEqual([scope]);
  });
});

describe("killing every seat in an emergency", () => {
  test("killAllSeats signals a scopeless seat's leader", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1"));
    world.seats.killAllSeats();
    expect(world.processOf(seat).signals).toEqual(["SIGKILL"]);
    expect(world.scopes.stops).toEqual([]);
  });

  test("killAllSeats keeps killing when one seat's SIGKILL throws", async () => {
    const world = createSeatWorld({ isCapping: true });
    const first = await world.spawned(spawnRequest("eli-1"));
    const second = await world.spawned(spawnRequest("eli-2"));
    const firstProcess = world.processOf(first);
    const secondProcess = world.processOf(second);
    const firstScope = scopeOf(world, first);
    const secondScope = scopeOf(world, second);
    const originalSignal = firstProcess.signal;
    firstProcess.signal = (): never => {
      throw new Error("kill denied");
    };
    world.seats.killAllSeats();
    // The throwing seat is warned about but does not stop the loop: the second seat is signaled and both scopes are stopped.
    expect(secondProcess.signals).toEqual(["SIGKILL"]);
    expect(world.logger.lines().some((line) => line.message.includes("emergency kill"))).toBe(true);
    expect(world.scopes.stops).toEqual(expect.arrayContaining([firstScope, secondScope]));
    firstProcess.signal = originalSignal;
  });
});
