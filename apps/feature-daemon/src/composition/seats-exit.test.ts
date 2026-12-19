import { describe, expect, test } from "bun:test";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  createSeatWorld,
  exitReportsHeard,
  exitsHeard,
  outputHeard,
  type SeatWorld,
  seatNamed,
  spawnRequest,
  until,
} from "./_seat-world.ts";
import {
  bytes,
  exitNaturally,
  frameOf,
  LABELS,
  LISTED_EXITS_LIMIT,
  LONG_AFTER_RETRIES_MS,
  runStopRetries,
  STOP_ATTEMPT_LIMIT,
  STOP_FAILURES_WITHOUT_END,
  STOP_RETRY_DELAY_MS,
  scopeOf,
} from "./_seats-fixtures.ts";

/*
 * How a seat's process ends on its own, over the real seat service wired as the daemon root wires it
 * (`_seat-world.ts`): what the exit stamps, publishes and frees, and what a seat in a capped scope
 * waits for before its exit is final.
 */

/** The code the exit-and-respawn tests end a seat with, so a replayed exit is told from the default. */
const EXIT_CODE_THREE = 3;

/** How many failed scope stops come before the one that succeeds. */
const FAILED_STOPS_BEFORE_SUCCESS = 3;

/** How long a stuck seat waits between background attempts to heal its wedged scope. */
const STUCK_SCOPE_HEAL_MS = 30_000;

function unwrapPath(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path ${raw} is not absolute`);
  }
  return parsed.value;
}

function listedSeats(world: SeatWorld): SeatName[] {
  return world.seats.list().map((summary) => summary.seat);
}

/** What a spawn of `claude` by the gym ran, in the daemon's own folder, from the world's first moment. */
const GYM_LAUNCH = {
  argv: [unwrapPath("/usr/bin/claude")],
  workDir: unwrapPath("/srv/seatd"),
  requester: "gym",
  startedAt: 1_000_000,
};

function expectedExitedSummary(seat: {
  readonly seat: SeatName;
  readonly pid: number;
  readonly episode: number | undefined;
}): Record<string, unknown> {
  return {
    seat: seat.seat,
    name: seat.seat,
    pid: seat.pid,
    // The scope ended with the seat, so the row names none.
    scope: undefined,
    episodeLabel: "ep-1",
    hasExited: true,
    exit: { code: 0, signal: undefined },
    // A spawn that named no folder ran in the daemon's own, which the exited seat's row still names.
    workDir: unwrapPath("/srv/seatd"),
    group: undefined,
    work: undefined,
    isPipe: false,
    hostSession: undefined,
    run: GYM_LAUNCH.startedAt,
    // What it ran and who asked stay readable after it exited, as where it worked does.
    launch: GYM_LAUNCH,
    id: `seat_${seat.episode}`,
    kind: "interactive",
    isEphemeral: false,
    tags: {},
  };
}

describe("a natural exit", () => {
  test("of a scopeless seat stamps it, publishes the exit once, closes the screen, revokes the token and keeps it listed where it worked", async () => {
    const world = createSeatWorld();
    const seat = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit({ code: 0, signal: undefined });
    await until(() => exitsHeard(watched).length === 1);
    expect(world.stampOf(seat.episode)).toEqual({
      reason: "natural",
      at: 1_000_000,
      exit: { code: 0, signal: undefined },
      cause: undefined,
    });
    expect(exitsHeard(watched)).toEqual([{ code: 0, signal: undefined }]);
    expect(world.screens.readFrame(seat.seat).ok).toBe(false);
    expect(world.isTokenLive(seat.token)).toBe(false);
    expect(world.processOf(seat).isDisposed).toBe(true);
    expect(world.seats.isAlive(seat.seat)).toBe(false);
    expect(world.seats.liveEpisode(seat.seat)).toBeUndefined();
    expect<unknown>(world.seats.list()).toEqual([expectedExitedSummary(seat)]);
    expect(world.journalKinds()).toEqual(["episode_labels_stamped", "episode_terminated"]);
  });

  test("publishes how the episode ended, the process's pid and the labels stamped at its spawn", async () => {
    const world = createSeatWorld();
    const labeled = await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-1", labels: LABELS }));
    const unlabeled = await world.spawned(spawnRequest("eli-2"));
    const watched = [world.watch(labeled.seat), world.watch(unlabeled.seat)];
    world.processOf(labeled).exit({ code: 0, signal: undefined });
    world.processOf(unlabeled).exit({ code: undefined, signal: "SIGSEGV" });
    await until(() => watched.every((observer) => exitsHeard(observer).length === 1));
    expect(watched.map(exitReportsHeard)).toEqual([
      [{ code: 0, signal: undefined, end: "natural", pid: labeled.pid, labels: LABELS }],
      [{ code: undefined, signal: "SIGSEGV", end: "signaled", pid: unlabeled.pid, labels: {} }],
    ]);
  });
});

describe("a natural exit, then a respawn", () => {
  test("frees the name for a new spawn", async () => {
    const world = createSeatWorld();
    const first = await exitNaturally(world, "eli-1");
    const second = await world.spawned(spawnRequest("eli-1"));
    expect(second.pid).not.toBe(first.pid);
    expect(world.seats.list().map((summary) => summary.hasExited)).toEqual([false]);
  });

  test("a spawn after an exit begins a new episode for events: the old exit is not replayed, and new output follows", async () => {
    const world = createSeatWorld();
    const first = await exitNaturally(world, "eli-1", { exit: { code: EXIT_CODE_THREE, signal: undefined } });
    expect(exitsHeard(world.replay(first.seat))).toEqual([{ code: EXIT_CODE_THREE, signal: undefined }]);
    const second = await world.spawned(spawnRequest("eli-1"));
    world.processOf(second).emit(bytes("new work"));
    const replayed = world.replay(second.seat);
    expect(exitsHeard(replayed)).toEqual([]);
    expect(outputHeard(replayed)).toBe("new work");
    expect(frameOf(world, second.seat)?.split("\n")[0]).toBe("new work");
  });

  test("a respawn whose launch fails tells events nothing, so the name's last exit is still the one retained", async () => {
    const world = createSeatWorld();
    const first = await exitNaturally(world, "eli-1", { exit: { code: EXIT_CODE_THREE, signal: undefined } });
    world.launcher.failNextSpawn("no pty");
    expect((await world.seats.spawn(spawnRequest("eli-1"))).ok).toBe(false);
    expect(exitsHeard(world.replay(first.seat))).toEqual([{ code: EXIT_CODE_THREE, signal: undefined }]);
  });
});

describe("a natural exit and the seat list", () => {
  test("keeps the 64 newest natural exits listed, a respawned name counted once at its newest exit", async () => {
    const world = createSeatWorld();
    await exitNaturally(world, "eli-a");
    await exitNaturally(world, "eli-a");
    for (let index = 1; index < LISTED_EXITS_LIMIT; index += 1) {
      await exitNaturally(world, `eli-${index}`);
    }
    expect(listedSeats(world)).toHaveLength(LISTED_EXITS_LIMIT);
    expect(listedSeats(world)).toContain(seatNamed("eli-a"));

    await exitNaturally(world, `eli-${LISTED_EXITS_LIMIT}`);
    expect(listedSeats(world)).toHaveLength(LISTED_EXITS_LIMIT);
    expect(listedSeats(world)).not.toContain(seatNamed("eli-a"));
  });

  test("of a scoped seat is stamped only once its scope is proven empty", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.failNextStops(1);
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit({ code: 0, signal: undefined });
    await until(() => world.scopes.stops.length === 1);
    await until(() => world.seats.list()[0]?.hasExited === true);
    expect(world.stampOf(seat.episode)).toBeUndefined();
    expect(exitsHeard(watched)).toEqual([]);
    world.clock.advance(STOP_RETRY_DELAY_MS);
    await until(() => exitsHeard(watched).length === 1);
    expect(world.stampOf(seat.episode)?.reason).toBe("natural");
    expect(world.scopes.stops).toHaveLength(2);
    expect(world.scopes.running).toEqual([]);
  });
});

describe("scope stops", () => {
  test("a failed stop is retried on the clock until it succeeds", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.failNextStops(FAILED_STOPS_BEFORE_SUCCESS);
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit({ code: 0, signal: undefined });
    await until(() => world.scopes.stops.length === 1);
    world.clock.advance(STOP_RETRY_DELAY_MS - 1);
    await until(() => world.scopes.stops.length === 1);
    expect(world.scopes.stops).toHaveLength(1);
    await runStopRetries(world, FAILED_STOPS_BEFORE_SUCCESS + 1);
    await until(() => exitsHeard(watched).length === 1);
    expect(world.stampOf(seat.episode)?.reason).toBe("natural");
  });

  test("a stop that never succeeds leaves the seat stuck, stamped as a truncation, with its name blocked", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit({ code: 0, signal: undefined });
    await until(() => world.scopes.stops.length === 1);
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    await until(() => exitsHeard(watched).length === 1);
    world.clock.advance(LONG_AFTER_RETRIES_MS);
    expect(world.scopes.stops).toHaveLength(STOP_ATTEMPT_LIMIT);
    expect(world.stampOf(seat.episode)?.reason).toBe("faultTruncated");
    // A stuck seat keeps its name and its slot, never its terminal.
    expect(world.processOf(seat).isDisposed).toBe(true);
    expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: seat.seat },
    });
    expect(world.seats.liveCount()).toBe(1);
  });
});

describe("stuck scope healing", () => {
  test("a stuck seat heals on its background timer once its scope stops, freeing its name and slot", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);
    const seat = await world.spawned(spawnRequest("eli-1"));
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit({ code: 0, signal: undefined });
    await until(() => world.scopes.stops.length === 1);
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    await until(() => exitsHeard(watched).length === 1);
    expect(world.seats.liveCount()).toBe(1);

    world.clock.advance(STUCK_SCOPE_HEAL_MS);
    await until(() => world.seats.liveCount() === 0);

    expect(exitsHeard(watched)).toHaveLength(1);
    expect(world.scopes.running).toEqual([]);
    const replacement = await world.spawned(spawnRequest("eli-1"));
    expect(replacement.pid).not.toBe(seat.pid);
  });

  test("a stuck seat whose scope later vanishes is reclaimed at once when a spawn checks admission", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    world.scopes.failNextStops(STOP_FAILURES_WITHOUT_END);
    const seat = await world.spawned(spawnRequest("eli-1"));
    const scope = scopeOf(world, seat);
    const watched = world.watch(seat.seat);
    world.processOf(seat).exit({ code: 0, signal: undefined });
    await until(() => world.scopes.stops.length === 1);
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    await until(() => exitsHeard(watched).length === 1);

    world.scopes.failNextStops(0);
    await world.scopes.stop(scope);
    const replacement = await world.spawned(spawnRequest("eli-1"));

    expect(replacement.pid).not.toBe(seat.pid);
    expect(exitsHeard(watched)).toHaveLength(1);
    expect(world.seats.liveCount()).toBe(1);
  });
});
