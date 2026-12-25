import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { LEADER_VANISHED_CAUSE, PROVEN_UNSEEN_EXIT, UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { SpawnedSeat } from "#features/seats/seat-service-deps.port.ts";
import { EXIT_REPORT_WAIT_MS } from "#features/seats/seat-unreported-kill.service.ts";
import { settle } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, spawnRequest } from "./_seat-world.ts";
import { STOP_ATTEMPT_LIMIT, STOP_RETRY_DELAY_MS, scopeOf } from "./_seats-fixtures.ts";

/*
 * A kill of a seat whose terminal holder stays connected and says nothing, as one stopped or wedged does: it confirms
 * no kill and reports no exit, and its connection never drops. Over the real seat service wired as the daemon root wires
 * it (`_seat-world.ts`), on a memory host where each process the launcher starts is a life of its pid. The kill answers
 * in bounded time, and the seat ends only on proof: its leader's recorded life has ended.
 */

/** A seat whose holder has gone silent, and the memory host its leader runs on. */
interface Silent {
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly seat: SpawnedSeat;
}

async function silentSeat(): Promise<Silent> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ isCapping: true, lives });
  const seat = await world.spawned(spawnRequest("eli-1"));
  // The holder never answers the stop, so the connection says at its deadline that nothing was confirmed.
  world.processOf(seat).stopExact = (): Promise<boolean> => Promise.resolve(false);
  return { world, lives, seat };
}

function isListed({ world, seat }: Silent): boolean {
  return world.seats.list().some((row) => row.seat === seat.seat);
}

/** A kill asked for: whether it has been answered yet, and its answer. */
interface Asked {
  isAnswered(): boolean;
  readonly answered: Promise<void>;
}

function killing({ world, seat }: Silent): Asked {
  let isAnswered = false;
  const answered = world.seats.kill(seat.seat).then(() => {
    isAnswered = true;
  });
  return { isAnswered: () => isAnswered, answered };
}

describe("a kill whose leader only its silent holder can report", () => {
  test("ends the leader by its own life and answers, and the seat ends as killed, once the wait for a report is over", async () => {
    const silent = await silentSeat();
    const { world, lives, seat } = silent;
    world.scopes.holdLeaderEntering(scopeOf(world, seat));
    const watched = world.watch(seat.seat);

    const kill = killing(silent);
    await settle();
    expect(lives.lifeOf(seat.pid).kind).toBe("absent");
    expect(kill.isAnswered()).toBe(false);

    world.clock.advance(EXIT_REPORT_WAIT_MS);
    await kill.answered;
    world.clock.advance(EXIT_REPORT_WAIT_MS);
    expect(isListed(silent)).toBe(false);
    expect(exitsHeard(watched)).toEqual([PROVEN_UNSEEN_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });

  test("answers though the leader is not proven dead, signals nothing, and leaves the seat stuck rather than ended", async () => {
    const silent = await silentSeat();
    const { world, lives, seat } = silent;
    world.scopes.holdLeaderEntering(scopeOf(world, seat));
    const watched = world.watch(seat.seat);
    lives.obscure(seat.pid);

    const kill = killing(silent);
    await settle();
    world.clock.advance(EXIT_REPORT_WAIT_MS);
    await kill.answered;
    expect(isListed(silent)).toBe(true);
    expect(exitsHeard(watched)).toEqual([]);

    for (let attempt = 2; attempt <= STOP_ATTEMPT_LIMIT; attempt += 1) {
      world.clock.advance(STOP_RETRY_DELAY_MS);
      await settle();
      world.clock.advance(EXIT_REPORT_WAIT_MS);
      await settle();
    }
    expect(world.seats.liveCount()).toBe(1);
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
    expect(lives.sent).toEqual([]);
  });
});

describe("a kill whose scope's stop answered, with a silent holder", () => {
  test("ends the seat once the wait for a report is over, on its leader's ended life, and not before", async () => {
    for (const outcome of ["stopped", "gone"] as const) {
      const silent = await silentSeat();
      const { world, lives, seat } = silent;
      world.scopes.stop = (): Promise<ScopeStopOutcome> => {
        lives.end(seat.pid);
        return Promise.resolve(outcome);
      };
      await world.seats.kill(seat.seat);
      expect(isListed(silent), outcome).toBe(true);

      world.clock.advance(EXIT_REPORT_WAIT_MS);
      expect(isListed(silent), outcome).toBe(false);
      const expected = {
        stopped: { reason: "killed" },
        gone: { reason: "faultTruncated", cause: LEADER_VANISHED_CAUSE },
      };
      expect(world.stampOf(seat.episode), outcome).toMatchObject(expected[outcome]);
    }
  });

  test("leaves the seat to its exit while its leader's life cannot be read", async () => {
    const silent = await silentSeat();
    const { world, lives, seat } = silent;
    lives.obscure(seat.pid);
    await world.seats.kill(seat.seat);
    world.clock.advance(EXIT_REPORT_WAIT_MS);
    expect(isListed(silent)).toBe(true);
    expect(world.seats.summary(seat.seat)?.exit).toBeUndefined();
  });
});
