import { describe, expect, test } from "bun:test";
import type { EpisodeExtensions, ReplyFields } from "#features/seats/episode-extensions.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import { createSeatWorld, exitsHeard, seatNamed, spawnRequest, until } from "./_seat-world.ts";
import { episodeId, exitNaturally, LABELS, OLD_SCOPE } from "./_seats-fixtures.ts";

/*
 * What decides whether a spawn is let in, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`): the running extensions' say over an episode, the seat ceiling and the survivors
 * of a previous run that count against it, and a kill that waits on a spawn still in flight.
 */

/** The scans that fail after the first answered one: the boot scan's retry and both spawns' scans. */
const SCANS_AFTER_THE_FIRST = 3;

/** What an extension is handed with each episode that opens. */
type EpisodeOpening = Parameters<EpisodeExtensions["opened"]>[1];

/** The fields the probe extension answers for an episode: none without a label, else two. */
function probeFieldsFor(episode: EpisodeId, labels: LabelMap): ReplyFields {
  const label: string | undefined = labels.episodeLabel;
  if (label === undefined) {
    return [];
  }
  return [
    ["probeId", `p-${episode}`],
    ["probeLabel", label],
  ];
}

describe("the running extensions (17-evaluation-layer.md section 6.3)", () => {
  test("each episode that opens is handed to them with its seat and labels, and their fields are the spawn's", async () => {
    const opened: unknown[] = [];
    const probe: EpisodeExtensions = {
      opened(episode: EpisodeId, opening: EpisodeOpening): ReplyFields {
        opened.push([episode, opening.seat, opening.labels]);
        return probeFieldsFor(episode, opening.labels);
      },
    };
    const world = createSeatWorld({ episodeExtensions: probe });
    const plain = await world.spawned(spawnRequest("eli-1"));
    const labeled = await world.spawned(spawnRequest("eli-2", { episodeLabel: "ep-1", labels: LABELS }));
    expect(plain.extensionFields).toEqual([]);
    expect(labeled.extensionFields).toEqual([
      ["probeId", `p-${labeled.episode}`],
      ["probeLabel", "ep-1"],
    ]);
    expect(opened).toEqual([
      [plain.episode, plain.seat, {}],
      [labeled.episode, labeled.seat, LABELS],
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
  test("a spawn at the ceiling is refused and journaled once per requester", async () => {
    const world = createSeatWorld({ maxSeats: 2 });
    await world.spawned(spawnRequest("eli-1"));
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
  });

  test("a survivor scope from a previous run holds a slot", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.spawned(spawnRequest("eli-1"));
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
  });

  test("a failed first survivor scan is unknown, so the next spawn scans again and counts the survivors", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    world.scopes.failNextScans(1);
    await world.seats.scanForeignScopes();
    await world.spawned(spawnRequest("eli-1"));
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
  });
});

describe("capacity and the survivor scans", () => {
  test("repeated baseline scan failures start nothing and recover only after the host scope count is known", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    world.scopes.failNextScans(2);
    const first = await world.seats.spawn(spawnRequest("eli-1"));
    const second = await world.seats.spawn(spawnRequest("eli-2"));
    expect(first.ok === false && first.error.kind).toBe("capacityExhausted");
    expect(second.ok === false && second.error.kind).toBe("capacityExhausted");
    expect(world.launcher.processes).toEqual([]);
    await world.spawned(spawnRequest("eli-1"));
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
    expect(world.seats.liveCount()).toBe(1);
  });

  test("failed later scans keep the survivors the last answered scan found", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 2 });
    world.scopes.seedSurvivor(OLD_SCOPE);
    await world.seats.scanForeignScopes();
    world.scopes.failNextScans(SCANS_AFTER_THE_FIRST);
    await world.seats.scanForeignScopes();
    const unknown = await world.seats.spawn(spawnRequest("eli-1"));
    expect(unknown.ok === false && unknown.error.kind).toBe("capacityExhausted");
    const refused = await world.seats.spawn(spawnRequest("eli-2"));
    expect(refused.ok === false && refused.error.kind).toBe("capacityExhausted");
    await world.spawned(spawnRequest("eli-1"));
  });

  test("a settled seat frees its slot", async () => {
    const world = createSeatWorld({ maxSeats: 1 });
    await exitNaturally(world, "eli-1");
    await world.spawned(spawnRequest("eli-2"));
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
    await Promise.resolve();
    expect(hasSettled).toBe(false);
    scan.resolve();
    expect(await waiting).toBe(true);
    expect(world.seats.isAlive(seat)).toBe(true);
    const started = await spawning;
    if (!started.ok) {
      throw new Error("spawn refused");
    }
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

  test("answers at once that nothing was in flight, for another seat or once the spawn answered", async () => {
    const world = createSeatWorld();
    await world.spawned(spawnRequest("eli-1"));
    expect(await world.seats.awaitSpawns(seatNamed("eli-1"))).toBe(false);
    expect(await world.seats.awaitSpawns(seatNamed("eli-2"))).toBe(false);
  });
});
