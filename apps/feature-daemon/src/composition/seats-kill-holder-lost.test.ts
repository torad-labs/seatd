import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { HOLDER_ENDED_CAUSE, UNOBSERVED_EXIT } from "#features/seats/seat.types.ts";
import type { SpawnedSeat } from "#features/seats/seat-service-deps.port.ts";
import { createSeatWorld, type SeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { scopeOf } from "./_seats-fixtures.ts";

/*
 * A seat whose terminal holder stops answering, so its process's exit can no longer be reported as it happens, over
 * the real seat service wired as the daemon root wires it (`_seat-world.ts`), on a memory host where each process the
 * launcher starts is a life of its pid. A kill is settled without that report only on proof that this very process is
 * dead: its leader's recorded life has ended. Each condition of that has its own test here, and where the leader is
 * placed is never such proof. Which exit such an end publishes, and so whether its resources are released, is the
 * lifecycle table's (`_seat-lifecycle-kill-rows.ts`).
 */

/** A seat started on a memory host, and that host. */
interface Held {
  readonly world: SeatWorld;
  readonly lives: ProcessSignalsMemory;
  readonly seat: SpawnedSeat;
}

async function heldSeat(): Promise<Held> {
  const lives = createProcessSignalsMemory();
  const world = createSeatWorld({ isCapping: true, lives });
  const seat = await world.spawned(spawnRequest("eli-1"));
  return { world, lives, seat };
}

/** Whether the seat is still listed. */
function isListed(held: Held): boolean {
  return held.world.seats.list().some((row) => row.seat === held.seat.seat);
}

/** Whether the seat is left to its exit: still listed, and no exit taken for it. */
function isLeftToItsExit(held: Held): boolean {
  return isListed(held) && held.world.seats.summary(held.seat.seat)?.exit === undefined;
}

/** How many promise turns pass before a test reads what did not happen: more than any answer here takes. */
const SETTLING_TURNS = 100;

/** Lets every promise callback that is going to run, run. */
async function settled(): Promise<void> {
  for (let turn = 0; turn < SETTLING_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

describe("a seat not being stopped when its holder stops answering", () => {
  test("is left as it is, though its leader's life has ended", async () => {
    const held = await heldSeat();
    held.lives.end(held.seat.pid);
    held.world.processOf(held.seat).loseReports();

    expect(isLeftToItsExit(held)).toBe(true);
  });
});

describe("a kill of a seat whose holder stopped answering, settled on its leader's death", () => {
  test("whose program had already ended with the holder ends at once, with the holder's end as its cause", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    world.processOf(seat).loseReports();
    lives.end(seat.pid);
    // systemd collected the scope its ended program emptied, so the stop finds no unit.
    await world.scopes.stop(scopeOf(world, seat));

    await world.seats.kill(seat.seat);

    expect(isListed(held)).toBe(false);
    expect(world.stampOf(seat.episode)).toMatchObject({
      reason: "faultTruncated",
      cause: HOLDER_ENDED_CAUSE,
    });
  });

  test("lost after its scope's stop emptied the scope, once its leader's life has ended, ends as killed", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    await world.seats.kill(seat.seat);
    expect(isLeftToItsExit(held)).toBe(true);

    lives.end(seat.pid);
    world.processOf(seat).loseReports();

    expect(isListed(held)).toBe(false);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });
});

describe("a kill of a seat whose holder stopped answering, left to its exit while it may run", () => {
  test("whose scope's stop has not answered is left to its exit, though its leader's life has ended", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    // The holder is lost before the stop fails, so the kill sent beside its retry reaches nothing.
    world.processOf(seat).loseReports();
    world.scopes.failNextStops(1);
    await world.seats.kill(seat.seat);

    lives.end(seat.pid);
    // An attempt to reach the holder again fails.
    world.processOf(seat).loseReports();

    expect(isLeftToItsExit(held)).toBe(true);
  });

  test("whose exit is still reported is left to it, though its leader's life has ended", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    lives.end(seat.pid);

    await world.seats.kill(seat.seat);

    expect(isLeftToItsExit(held)).toBe(true);
  });
});

describe("a kill of a seat whose holder stopped answering, left to its exit while its leader is not proven dead", () => {
  test("whose leader's life still runs is left to its exit, though it reads outside its scope", async () => {
    const held = await heldSeat();
    const { world, seat } = held;
    await world.seats.kill(seat.seat);

    world.scopes.loseLeader(scopeOf(world, seat));
    world.processOf(seat).loseReports();

    expect(isLeftToItsExit(held)).toBe(true);
  });

  test("whose leader's life the host will not answer for is left to its exit", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    await world.seats.kill(seat.seat);

    lives.obscure(seat.pid);
    world.scopes.loseLeader(scopeOf(world, seat));
    world.processOf(seat).loseReports();

    expect(isLeftToItsExit(held)).toBe(true);
  });

  test("whose leader's life was never read is left to its exit", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    await world.seats.kill(seat.seat);

    world.scopes.loseLeader(scopeOf(world, seat));
    world.processOf(seat).loseReports();

    expect(world.seats.list().map((row) => row.seat)).toEqual([seat.seat]);
  });
});

/** A kill in flight through the seat's holder, which takes it and stalls; whether it has answered yet. */
interface InFlight {
  readonly stalled: PromiseWithResolvers<boolean>;
  isAnswered(): boolean;
  readonly answered: Promise<void>;
}

/** Kills the seat while its leader is still entering its scope, so the kill goes on to the stalled holder. */
async function killThroughStalledHolder(held: Held): Promise<InFlight> {
  const { world, seat } = held;
  world.scopes.holdLeaderEntering(scopeOf(world, seat));
  const stalled = Promise.withResolvers<boolean>();
  world.processOf(seat).stopExact = (): Promise<boolean> => stalled.promise;
  let isAnswered = false;
  const answered = world.seats.kill(seat.seat).then(() => {
    isAnswered = true;
  });
  await until(() => world.scopes.stops.length === 1);
  return { stalled, isAnswered: () => isAnswered, answered };
}

describe("a kill in flight through the holder of its seat when that holder stops answering", () => {
  test("ends the leader's own life, which outlived the holder, and answers once it has ended, as killed", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    const kill = await killThroughStalledHolder(held);

    // The holder dies; the launcher it started outlives it, and reads outside the scope it has not entered.
    world.scopes.loseLeader(scopeOf(world, seat));
    world.processOf(seat).loseReports();
    kill.stalled.resolve(false);
    await kill.answered;

    expect(lives.lifeOf(seat.pid).kind).toBe("absent");
    expect(isListed(held)).toBe(false);
    expect(world.stampOf(seat.episode)?.reason).toBe("killed");
  });

  test("waits while the host will not answer for its leader's life", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    const kill = await killThroughStalledHolder(held);

    lives.obscure(seat.pid);
    world.processOf(seat).loseReports();
    kill.stalled.resolve(false);
    await settled();

    expect(kill.isAnswered()).toBe(false);
    expect(isLeftToItsExit(held)).toBe(true);
  });

  test("waits for the exit while the holder still reports it, though its leader's life has ended", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    const kill = await killThroughStalledHolder(held);

    lives.end(seat.pid);
    kill.stalled.resolve(false);
    await settled();
    expect(kill.isAnswered()).toBe(false);

    world.processOf(seat).exit(UNOBSERVED_EXIT);
    await kill.answered;
    expect(isListed(held)).toBe(false);
  });
});

describe("a kill in flight through the holder of its seat when that holder stops answering and the number moves on", () => {
  test("never signals the process its leader's number now belongs to, and counts nothing delivered", async () => {
    const held = await heldSeat();
    const { world, lives, seat } = held;
    const kill = await killThroughStalledHolder(held);

    // The holder dies, its leader's life ends unseen, and the kernel gives the number to another process.
    world.processOf(seat).loseReports();
    lives.end(seat.pid);
    const stranger = lives.run(seat.pid);
    kill.stalled.resolve(false);
    await kill.answered;

    expect(lives.presenceOf(stranger)).toBe("alive");
    expect(lives.sent).toEqual([]);
    expect(world.stampOf(seat.episode)).toMatchObject({
      reason: "faultTruncated",
      cause: HOLDER_ENDED_CAUSE,
    });
  });
});
