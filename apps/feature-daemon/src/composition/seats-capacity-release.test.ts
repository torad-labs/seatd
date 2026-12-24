import { describe, expect, test } from "bun:test";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { CapacityWaitOutcome } from "#features/seats/seat-capacity-wait.types.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import { CAPACITY_RECHECK_MS, type HeldWait, holdOne, look, released, startWait } from "./_seats-capacity.ts";
import {
  LONG_AFTER_RETRIES_MS,
  NATURAL_EXIT,
  OLD_SCOPE,
  runStopRetries,
  STOP_ATTEMPT_LIMIT,
  STOP_RETRY_DELAY_MS,
} from "./_seats-fixtures.ts";

/*
 * Each change that frees a slot releases a caller held at the ceiling (docs/architecture.md, "Waiting for a seat
 * slot"), over the real seat service wired as the daemon root wires it (`_seat-world.ts`): every lifecycle transition
 * that leaves a slot-holding state for one that holds none (the list `seats-capacity-wait.test.ts` derives from the
 * machine's table), a transition that keeps the slot releasing no one, and the openings the host alone knows of,
 * which the period of asking again finds. Each test holds one caller at a ceiling of one, frees the slot, and expects
 * the caller answered and the next spawn let in.
 */

/** How long a stuck seat waits between background attempts to heal its wedged scope. */
const STUCK_SCOPE_HEAL_MS = 30_000;
/** How long after a seat sticks its caller is held: off every period of asking the host, as the heal is. */
const HOLD_AFTER_STUCK_MS = 1000;

/** The held caller's answer, once a spawn the opening lets in has been made after it. */
async function answerThenSpawn(world: SeatWorld, held: HeldWait): Promise<CapacityWaitOutcome> {
  const answer = await held.done;
  await world.spawned(spawnRequest("eli-next"));
  return answer;
}

test("exitedAwaitingScope to settled and killing to settled both wait for scope stop proof", async () => {
  for (const [transition, answer] of [
    ["natural", undefined],
    ["kill", { ok: true, value: undefined }],
  ] as const) {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const held = await holdOne(world);
    world.scopes.failNextStops(1);
    let killed: ReturnType<typeof world.seats.kill> | undefined;
    if (transition === "natural") {
      world.processOf(seat).exit(NATURAL_EXIT);
    } else {
      killed = world.seats.kill(seat.seat);
    }
    await until(() => world.scopes.stops.length === 1);
    expect((await look(world)).kind, transition).toBe("full");
    expect(held.answer(), transition).toBeUndefined();
    world.clock.advance(STOP_RETRY_DELAY_MS);
    expect(await answerThenSpawn(world, held), transition).toEqual(released());
    expect(await killed, transition).toEqual(answer);
  }
});

test("stuck to removed: a wedged scope the heal stops, though the last scan still listed it", async () => {
  const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
  world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);
  const seat = await world.spawned(spawnRequest("eli-1"));
  const watched = world.watch(seat.seat);
  world.processOf(seat).exit(NATURAL_EXIT);
  await until(() => world.scopes.stops.length === 1);
  await runStopRetries(world, STOP_ATTEMPT_LIMIT);
  await until(() => exitsHeard(watched).length === 1);
  // Held a moment after the seat stuck, so no period of asking the host falls on the heal.
  world.clock.advance(HOLD_AFTER_STUCK_MS);
  const held = await holdOne(world);
  // A look before the heal scans while the wedged scope runs, so the last scan lists it.
  world.clock.advance(LONG_AFTER_RETRIES_MS - HOLD_AFTER_STUCK_MS);
  expect(world.scopes.stops).toHaveLength(STOP_ATTEMPT_LIMIT);
  expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
  // A stuck seat keeps its name and its slot, never its terminal.
  expect(world.processOf(seat).isDisposed).toBe(true);
  expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual({
    ok: false,
    error: { kind: "alreadyLive", seat: seat.seat },
  });
  expect(world.seats.liveCount()).toBe(1);
  world.clock.advance(STUCK_SCOPE_HEAL_MS - LONG_AFTER_RETRIES_MS - 1);
  expect((await look(world)).kind).toBe("full");
  expect(held.answer()).toBeUndefined();
  world.clock.advance(1);
  expect(await held.done).toEqual(released());
  await until(() => world.seats.liveCount() === 0);

  expect(exitsHeard(watched)).toHaveLength(1);
  expect(world.scopes.running).toEqual([]);
  const replacement = await world.spawned(spawnRequest("eli-1"));
  expect(replacement.pid).not.toBe(seat.pid);
});

describe("a scan already in flight when a slot frees", () => {
  test("is not the answer the held callers get: they ask once more when it answers, and are released at once", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit(NATURAL_EXIT);
    await until(() => world.scopes.stops.length === 1);
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    await until(() => exitsHeard(watched).length === 1);
    world.clock.advance(HOLD_AFTER_STUCK_MS);
    const held = await holdOne(world);
    // The last scan lists the wedged scope, and no period of asking the host falls between here and the heal.
    world.clock.advance(STUCK_SCOPE_HEAL_MS - HOLD_AFTER_STUCK_MS - 1);
    expect((await look(world)).kind).toBe("full");
    // A spawn refused at the ceiling scans, and its slow answer lists the scope as it runs.
    const scan = world.scopes.holdNextScan();
    const scansBefore = world.scopes.asked.scans;
    const refused = world.seats.spawn(spawnRequest("eli-2"));
    await until(() => world.scopes.asked.scans === scansBefore + 1);
    // The heal ends the seat and the scope with it; the callers' question joins the scan that still lists the scope.
    world.clock.advance(1);
    await until(() => world.seats.liveCount() === 0);
    scan.answer();
    await refused;
    await until(() => held.answer() !== undefined);
    expect(held.answer()).toEqual(released());
  });
});

describe("a kill or a failed launch frees its slot", () => {
  test("spawning to removed: a launch that fails gives its slot back", async () => {
    const world = createSeatWorld({ maxSeats: 1 });
    const launch = world.launcher.holdNextSpawn();
    const spawning = world.seats.spawn(spawnRequest("eli-1"));
    await until(() => world.seats.liveCount() === 1);
    const held = await holdOne(world);
    expect(held.answer()).toBeUndefined();
    world.launcher.failNextSpawn("exec failed");
    launch.answer();
    expect(await answerThenSpawn(world, held)).toEqual(released());
    expect((await spawning).ok).toBe(false);
  });
});

describe("the openings only the host knows of, found by asking again while a caller waits", () => {
  test("a survivor scan that answers turns an unknown set into a known one with room", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    world.scopes.failNextScans(1);
    const held = startWait(world);
    await until(() => world.clock.pendingTimers > 0);
    expect(held.answer()).toBeUndefined();
    await world.seats.scanForeignScopes();
    expect(await answerThenSpawn(world, held)).toEqual(released());
  });

  test("each period releases a vanished scope's slot, and that of a seat whose program ended unheard", async () => {
    const lives = createProcessSignalsMemory();
    const world = createSeatWorld({ isCapping: true, maxSeats: 1, lives });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.seats.scanForeignScopes();
    const inherited = await holdOne(world);
    await world.scopes.stop(OLD_SCOPE);
    expect(inherited.answer()).toBeUndefined();
    world.clock.advance(CAPACITY_RECHECK_MS);
    expect(await inherited.done).toEqual(released());
    const seat = await world.spawned(spawnRequest("eli-1"));
    const held = await holdOne(world);
    lives.end(seat.pid);
    expect(held.answer()).toBeUndefined();
    world.clock.advance(CAPACITY_RECHECK_MS);
    expect(await answerThenSpawn(world, held)).toEqual(released());
    expect(world.seats.isAlive(seatNamed("eli-1"))).toBe(false);
  });
});
