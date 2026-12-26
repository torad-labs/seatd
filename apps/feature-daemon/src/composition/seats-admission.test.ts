import { describe, expect, test } from "bun:test";
import type { EpisodeExtensions, ReplyFields } from "#features/seats/episode-extensions.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { settle } from "./_pipe-seat-world.ts";
import {
  createSeatWorld,
  exitsHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import {
  episodeId,
  LABELS,
  NATURAL_EXIT,
  OLD_SCOPE,
  runStopRetries,
  SCAN_WAIT_MS,
  STOP_ATTEMPT_LIMIT,
} from "./_seats-fixtures.ts";

/*
 * What decides whether a spawn is let in, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`): the running extensions' say over an episode, the seat ceiling and the survivors
 * of a previous run that count against it, and a kill that waits on a spawn still in flight.
 */

/** An explicit scan, the spawns' own and the next one they ask for all fail before the host answers again. */
const FAILED_SCANS = 3;
/** How long after a failed scan a waiting spawn asks for another. */
const COUNT_AGAIN_MS = 5000;

/** Turns the clock past each failed scan's wait, until `pending` answers. */
async function countingAgain<Answer>(world: SeatWorld, pending: Promise<Answer>): Promise<Answer> {
  for (let scan = 0; scan < FAILED_SCANS; scan += 1) {
    await settle();
    world.clock.advance(COUNT_AGAIN_MS);
  }
  return await pending;
}

describe("the running extensions (17-evaluation-layer.md section 6.3)", () => {
  test("the spawn reply carries the extension's fields for labeled and unlabeled episodes", async () => {
    const probe: EpisodeExtensions = {
      opened(episode: EpisodeId, { seat, labels }: Parameters<EpisodeExtensions["opened"]>[1]): ReplyFields {
        return [
          ["probeId", `p-${episode}`],
          ["probeSeat", seat],
          ["probeLabels", JSON.stringify(labels)],
        ];
      },
    };
    const world = createSeatWorld({ episodeExtensions: probe });
    const plain = await world.spawned(spawnRequest("eli-1"));
    const labeled = await world.spawned(spawnRequest("eli-2", { episodeLabel: "ep-1", labels: LABELS }));
    expect(plain.extensionFields).toEqual([
      ["probeId", `p-${plain.episode}`],
      ["probeSeat", plain.seat],
      ["probeLabels", "{}"],
    ]);
    expect(labeled.extensionFields).toEqual([
      ["probeId", `p-${labeled.episode}`],
      ["probeSeat", labeled.seat],
      ["probeLabels", JSON.stringify(LABELS)],
    ]);
  });
});

describe("an episode a running extension refuses", () => {
  test("is refused after launch, and the attempt is stopped", async () => {
    const refusing: EpisodeExtensions = {
      opened(): ReplyFields {
        throw new Error("the probe refuses ep-1");
      },
    };
    const world = createSeatWorld({ episodeExtensions: refusing });
    const watched = world.watch(seatNamed("eli-1"));
    expect(await world.seats.spawn(spawnRequest("eli-1", { episodeLabel: "ep-1" }))).toEqual({
      ok: false,
      error: { kind: "launchFailed", reason: "the probe refuses ep-1" },
    });
    const [attempt] = world.launcher.processes;
    if (attempt === undefined) {
      throw new Error("the refused episode's attempt never launched");
    }
    await until(() => exitsHeard(watched).length === 1);
    expect(attempt.signals).toEqual(["SIGKILL"]);
    expect(world.isTokenLive(attempt.spec.env.TORAD_SEAT_TOKEN ?? "")).toBe(false);
    expect(world.stampOf(episodeId(1))).toMatchObject({
      reason: "spawnFailed",
      cause: "the probe refuses ep-1",
    });
    expect(world.seats.list()).toEqual([]);
  });
});

describe("capacity", () => {
  test("the ceiling rejects once per requester until a settled exit frees its slot", async () => {
    const world = createSeatWorld({ maxSeats: 2 });
    const first = await world.spawned(spawnRequest("eli-1"));
    await world.spawned(spawnRequest("eli-2"));
    const refused = await world.seats.spawn(spawnRequest("eli-3"));
    await world.seats.spawn(spawnRequest("eli-4"));
    expect(refused).toEqual({
      ok: false,
      error: {
        kind: "capacityExhausted",
        detail: "SEAT_CAPACITY_EXHAUSTED: 2/2 seats occupied (2 live, 0 exited-with-pending-scope)",
      },
    });
    expect(world.journalKinds()).toEqual(["spawn_rejected_capacity"]);
    expect(world.seats.liveCount()).toBe(2);

    const watched = world.watch(first.seat);
    world.processOf(first).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    expect(world.seats.liveCount()).toBe(1);
    await world.spawned(spawnRequest("eli-3"));
    expect(world.seats.liveCount()).toBe(2);
  });
});

describe("capacity and the survivor scans", () => {
  test("a spawn waits through failed scans, launches nothing meanwhile, and starts once survivors are counted", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    world.scopes.failNextScans(FAILED_SCANS);
    await world.seats.scanForeignScopes();
    const waiting = world.seats.spawn(spawnRequest("eli-1"));
    await settle();
    expect(world.launcher.processes).toEqual([]);
    expect((await countingAgain(world, waiting)).ok).toBe(true);
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
    expect(world.seats.liveCount()).toBe(1);
  });

  test("failed later scans keep the survivors the last answered scan found", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.seats.scanForeignScopes();
    world.scopes.failNextScans(FAILED_SCANS);
    await world.seats.scanForeignScopes();
    expect((await countingAgain(world, world.seats.spawn(spawnRequest("eli-1")))).ok).toBe(true);
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
  });

  test("a spawn waiting for the count ends with its caller, a stop or the quiesce, and starts nothing", async () => {
    for (const end of ["caller", "stop", "quiesce"] as const) {
      const world = createSeatWorld({ isCapping: true });
      world.scopes.failNextScans(FAILED_SCANS);
      const connection = new AbortController();
      const waiting = world.seats.spawn(spawnRequest("eli-1"), { connectionLost: connection.signal });
      await settle();
      if (end === "caller") {
        connection.abort();
      } else if (end === "stop") {
        world.seats.stopLaunches(seatNamed("eli-1"));
      } else {
        world.seats.endWaits();
      }
      expect((await waiting).ok, end).toBe(false);
      expect(world.launcher.processes, end).toEqual([]);
    }
  });
});

describe("a survivor scan slower than its callers wait", () => {
  test("lets the daemon's start go on, and every spawn waits for the same scan and is admitted by its answer", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 3 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    const scan = world.scopes.holdNextScan();
    const timersBefore = world.clock.pendingTimers;
    const starting = world.seats.scanForeignScopes();
    const early = world.seats.spawn(spawnRequest("eli-1"));
    await until(() => world.clock.pendingTimers === timersBefore + 2);
    world.clock.advance(SCAN_WAIT_MS);
    await starting;
    await settle();
    expect(world.launcher.processes).toEqual([]);
    const joining = world.seats.spawn(spawnRequest("eli-2"));
    await settle();
    scan.answer();
    expect((await early).ok).toBe(true);
    expect((await joining).ok).toBe(true);
    expect(world.scopes.asked.scans).toBe(1);
  });

  test("does not free a seat that started and stuck after it began, whose scope it never saw", async () => {
    const world = createSeatWorld({ isCapping: true });
    await world.seats.scanForeignScopes();
    const scan = world.scopes.holdNextScan();
    const scanning = world.seats.scanForeignScopes();
    world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit(NATURAL_EXIT);
    await until(() => world.scopes.stops.length === 1);
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    await until(() => exitsHeard(watched).length === 1);
    await scanning;
    scan.answer();
    await settle();
    expect(world.seats.liveCount()).toBe(1);
  });
});

describe("waiting for a spawn in flight", () => {
  test("waits while the spawn waits on systemd, then the seat is there to kill", async () => {
    const scan = Promise.withResolvers<void>();
    const world = createSeatWorld({ survivorScan: scan.promise });
    const seat = seatNamed("eli-1");
    const spawning = world.seats.spawn(spawnRequest("eli-1"));
    // Before admission the seat has no record: a kill now would find nothing and the seat would come up after.
    expect(world.seats.isAlive(seat)).toBe(false);
    let hasSettled = false;
    const waiting = world.seats.awaitSpawns(seat).then((wasSpawning) => {
      hasSettled = true;
      return wasSpawning;
    });
    expect(await world.seats.awaitSpawns(seatNamed("eli-2"))).toBe(false);
    expect(hasSettled).toBe(false);
    scan.resolve();
    expect(await waiting).toBe(true);
    expect(world.seats.isAlive(seat)).toBe(true);
    const started = await spawning;
    if (!started.ok) {
      throw new Error("spawn refused");
    }
    expect(await world.seats.awaitSpawns(seat)).toBe(false);
    expect(await world.seats.kill(seat)).toEqual({ ok: true, value: undefined });
    expect(world.processOf(started.value).signals).toEqual(["SIGKILL"]);
  });

  test("answers that a spawn was in flight even when it failed, and the seat is gone", async () => {
    const scan = Promise.withResolvers<void>();
    const world = createSeatWorld({ survivorScan: scan.promise });
    const seat = seatNamed("eli-1");
    const spawning = world.seats.spawn(spawnRequest("eli-1", { provider: "not-allowlisted" }));
    const waiting = world.seats.awaitSpawns(seat);
    scan.resolve();
    expect(await waiting).toBe(true);
    expect((await spawning).ok).toBe(false);
    expect(await world.seats.kill(seat)).toEqual({ ok: false, error: { kind: "seatGone", seat } });
  });
});
