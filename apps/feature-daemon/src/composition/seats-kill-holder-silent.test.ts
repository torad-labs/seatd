import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { LEADER_VANISHED_CAUSE, PROVEN_UNSEEN_EXIT, UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import { EXIT_EVIDENCE_WAIT_MS } from "#features/seats/seat-control.service.ts";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { SpawnedSeat } from "#features/seats/seat-service-deps.port.ts";
import { EXIT_REPORT_WAIT_MS } from "#features/seats/seat-unreported-kill.service.ts";
import { settle } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, type SeatWorld, spawnRequest } from "./_seat-world.ts";
import {
  episodeOf,
  STOP_ATTEMPT_LIMIT,
  STOP_RETRY_DELAY_MS,
  STUCK_SCOPE_HEAL_MS,
  scopeOf,
} from "./_seats-fixtures.ts";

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

async function silentSeat({ isCapping }: { readonly isCapping: boolean }): Promise<Silent> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ isCapping, lives });
  const seat = await world.spawned(spawnRequest("eli-1"));
  // The holder never answers the stop, so the connection says at its deadline that nothing was confirmed.
  world.processOf(seat).stopExact = (): Promise<boolean> => Promise.resolve(false);
  return { world, lives, seat };
}

/** Runs every try left of a stop whose first has failed, each once its delay is over and its wait for a report too. */
async function runTriesLeft({ world }: Silent): Promise<void> {
  for (let attempt = 2; attempt <= STOP_ATTEMPT_LIMIT; attempt += 1) {
    world.clock.advance(STOP_RETRY_DELAY_MS);
    await settle();
    world.clock.advance(EXIT_REPORT_WAIT_MS);
    await settle();
  }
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
    const silent = await silentSeat({ isCapping: true });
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
    const silent = await silentSeat({ isCapping: true });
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

    await runTriesLeft(silent);
    expect(world.seats.liveCount()).toBe(1);
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
    expect(lives.sent).toEqual([]);
  });
});

describe("a kill whose scope's stop answered, with a silent holder", () => {
  test("ends the seat once the wait for a report is over, on its leader's ended life, and not before", async () => {
    for (const outcome of ["stopped", "gone"] as const) {
      const silent = await silentSeat({ isCapping: true });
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

  test("leaves the seat stuck, never ended, while its leader's life cannot be read, and frees it once that is read as over", async () => {
    const silent = await silentSeat({ isCapping: true });
    const { world, lives, seat } = silent;
    const watched = world.watch(seat.seat);
    lives.obscure(seat.pid);
    await world.seats.kill(seat.seat);
    world.clock.advance(EXIT_REPORT_WAIT_MS);
    await settle();
    expect(exitsHeard(watched)).toEqual([]);

    await runTriesLeft(silent);
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(world.seats.liveCount()).toBe(1);

    lives.reveal(seat.pid);
    world.clock.advance(STUCK_SCOPE_HEAL_MS);
    await settle();
    expect(world.seats.liveCount()).toBe(0);
  });
});

describe("a kill of a seat with no scope, with a silent holder", () => {
  test("ends the leader by its own life and answers, and the seat ends as killed", async () => {
    const silent = await silentSeat({ isCapping: false });
    const { world, lives, seat } = silent;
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

  test("answers though the leader cannot be reached, leaves the seat stuck, and ends the leader once it can", async () => {
    const silent = await silentSeat({ isCapping: false });
    const { world, lives, seat } = silent;
    const watched = world.watch(seat.seat);
    lives.obscure(seat.pid);

    const kill = killing(silent);
    await settle();
    world.clock.advance(EXIT_REPORT_WAIT_MS);
    await kill.answered;
    await runTriesLeft(silent);
    expect(world.seats.liveCount()).toBe(1);
    expect(exitsHeard(watched)).toEqual([UNOBSERVED_EXIT]);
    expect(lives.sent).toEqual([]);

    lives.reveal(seat.pid);
    world.clock.advance(STUCK_SCOPE_HEAL_MS);
    await settle();
    expect(lives.lifeOf(seat.pid).kind).toBe("absent");
    expect(world.seats.liveCount()).toBe(0);
  });
});

describe("a Stop by episode of a seat with no scope, with a silent holder", () => {
  test("is delivered to the leader's own life, and the seat ends as killed though no exit is reported", async () => {
    const silent = await silentSeat({ isCapping: false });
    const { world, lives, seat } = silent;

    const stopping = world.seats.killEpisode(episodeOf(seat));
    await settle();
    expect(lives.lifeOf(seat.pid).kind).toBe("absent");
    world.clock.advance(EXIT_EVIDENCE_WAIT_MS);
    expect(await stopping).toEqual({ isStopped: true, exit: undefined });
    world.clock.advance(EXIT_REPORT_WAIT_MS);
    expect(isListed(silent)).toBe(false);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });

  test("is not delivered while the leader's life cannot be read, and the seat lives on with nothing sent", async () => {
    const silent = await silentSeat({ isCapping: false });
    const { world, lives, seat } = silent;
    lives.obscure(seat.pid);
    expect(await world.seats.killEpisode(episodeOf(seat))).toEqual({ isStopped: false, exit: undefined });
    expect(world.seats.isAlive(seat.seat)).toBe(true);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    expect(lives.sent).toEqual([]);
  });
});
