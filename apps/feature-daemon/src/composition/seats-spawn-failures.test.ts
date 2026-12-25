import { describe, expect, test } from "bun:test";
import type { ProcessSpawnFailure, ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { err, type Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { scopeNamed } from "./_pipe-seat-world.ts";
import { createSeatWorld, exitsHeard, seatNamed, spawnRequest, until } from "./_seat-world.ts";
import {
  episodeId,
  KILL_EXIT,
  LONG_AFTER_RETRIES_MS,
  runStopRetries,
  STOP_ATTEMPT_LIMIT,
  STOP_FAILURES_WITHOUT_END,
  STOP_RETRY_DELAY_MS,
} from "./_seats-fixtures.ts";

/*
 * A spawn whose launch succeeded and whose bookkeeping then failed, and the scope a failed launch
 * leaves behind, over the real seat service wired as the daemon root wires it (`_seat-world.ts`).
 */

describe("a bookkeeping failure after launch", () => {
  test("holds the name until its scope is proven stopped", async () => {
    const world = createSeatWorld({ isCapping: true });
    const watched = world.watch(seatNamed("eli-1"));
    world.scopes.failNextStops(1);
    world.engines.failNextCreate("no screen");
    const failed = await world.seats.spawn(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    expect(failed).toEqual({ ok: false, error: { kind: "launchFailed", reason: "no screen" } });
    const [attempt] = world.launcher.processes;
    const attemptScope = attempt?.spec.scope?.scope;
    if (attempt === undefined || attemptScope === undefined) {
      throw new Error("the bookkeeping-failure attempt ran without a scope");
    }
    await until(() => world.scopes.stops.length === 1);
    // The failed stop is retried on the clock, and the leader is signaled as damage control
    // while the stop is retried (`pty/Lifecycle.kt:1207-1217`). The scope stop still owns the
    // teardown: descendants may live in the scope after its leader dies
    // (`server/Dispatch.kt:781-805`).
    await until(() => attempt.hasExited);
    expect(attempt.signals).toEqual(["SIGKILL"]);
    expect(world.stampOf(episodeId(1))).toMatchObject({ reason: "spawnFailed", cause: "no screen" });
    // The first stop failed, so the name stays occupied and a respawn is refused while the retry
    // waits on the clock. The token is already revoked: the hold is the registry record.
    expect(world.isTokenLive(attempt.spec.env.TORAD_SEAT_TOKEN ?? "")).toBe(false);
    expect(world.seats.list().map((summary) => summary.seat)).toEqual([seatNamed("eli-1")]);
    expect(await world.seats.spawn(spawnRequest("eli-1", { episodeLabel: "ep-2" }))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: seatNamed("eli-1") },
    });
    // The attempt's exit alone does not free the name while its scope stop is unconfirmed.
    await until(() => world.seats.list()[0]?.hasExited === true);
    expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: seatNamed("eli-1") },
    });
    expect(exitsHeard(watched)).toEqual([]);
    world.clock.advance(STOP_RETRY_DELAY_MS);
    await until(() => world.seats.list().length === 0);
    expect(world.scopes.stops).toEqual([attemptScope, attemptScope]);
    expect(world.scopes.running).toEqual([]);
    expect(exitsHeard(watched)).toEqual([KILL_EXIT]);
    await world.spawned(spawnRequest("eli-1", { episodeLabel: "ep-2" }));
  });
});

describe("a bookkeeping failure whose scope never stops", () => {
  test("keeps the name and its slot blocked", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    const watched = world.watch(seatNamed("eli-1"));
    world.scopes.failNextStops(STOP_FAILURES_WITHOUT_END);
    world.engines.failNextCreate("no screen");
    const failed = await world.seats.spawn(spawnRequest("eli-1", { episodeLabel: "ep-1" }));
    expect(failed).toEqual({ ok: false, error: { kind: "launchFailed", reason: "no screen" } });
    const [attempt] = world.launcher.processes;
    await until(() => world.scopes.stops.length === 1);
    attempt?.exit({ code: undefined, signal: "SIGKILL" });
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    await until(() => exitsHeard(watched).length === 1);
    world.clock.advance(LONG_AFTER_RETRIES_MS);
    expect(world.scopes.stops).toHaveLength(STOP_ATTEMPT_LIMIT);
    expect(world.stampOf(episodeId(1))).toMatchObject({ reason: "spawnFailed", cause: "no screen" });
    expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: seatNamed("eli-1") },
    });
    expect(await world.seats.spawn(spawnRequest("eli-2"))).toEqual({
      ok: false,
      error: {
        kind: "capacityExhausted",
        detail: "SEAT_CAPACITY_EXHAUSTED: 1/1 seats occupied (0 live, 1 exited-with-pending-scope)",
      },
    });
    expect(world.seats.liveCount()).toBe(1);
  });
});

describe("failed spawn scope cleanup", () => {
  test("a capped launch failure retries a failed scope stop", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.failNextStops(1);
    world.launcher.failNextSpawn("no pty");
    const result = await world.seats.spawn(spawnRequest("eli-1"));
    expect(result.ok).toBe(false);
    await until(() => world.scopes.stops.length === 1);
    expect(world.scopes.running).toHaveLength(1);
    expect(world.scopes.stops).toHaveLength(1);
    world.clock.advance(STOP_RETRY_DELAY_MS);
    await until(() => world.scopes.stops.length === 2);
    expect(world.scopes.running).toEqual([]);
    expect(world.scopes.stops[0]).toBe(world.scopes.stops[1]);
  });
});

describe("a launch that throws", () => {
  test("reaches the caller, and releases the name, the slot, the token and the prepared scope", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    const { spawn } = world.launcher;
    let token = "";
    world.launcher.spawn = (spec: ProcessSpec): never => {
      ({ token } = spec.owner);
      throw new Error("the launcher broke");
    };

    await expect(world.seats.spawn(spawnRequest("eli-1"))).rejects.toThrow("the launcher broke");

    expect(token).not.toBe("");
    expect(world.isTokenLive(token)).toBe(false);
    expect(world.seats.list()).toEqual([]);
    expect(world.scopes.stops).toHaveLength(1);
    expect(world.scopes.running).toEqual([]);
    world.launcher.spawn = spawn;
    expect((await world.seats.spawn(spawnRequest("eli-1"))).ok).toBe(true);
  });

  test("leaves a program that is only registered again running in its scope", async () => {
    const world = createSeatWorld({ isCapping: true });
    const scope = scopeNamed("seatd-spawn-desk-1-0abc.scope");
    world.scopes.seedSurvivor(scope);
    const launcher = {
      spawn: (): never => {
        throw new Error("its start could not be read");
      },
    };
    const again = world.seats.spawn(spawnRequest("desk-1"), {
      launcher,
      scope: { scope, argvPrefix: [], env: {} },
    });

    await expect(again).rejects.toThrow("its start could not be read");

    expect(world.seats.list()).toEqual([]);
    expect(world.scopes.stops).toEqual([]);
    expect(world.scopes.running).toEqual([scope]);
  });
});

describe("a store that fails as the launched program is recorded", () => {
  test("ends that program and refuses the launch, and releases the name, the slot, the token and the scope", async () => {
    const world = createSeatWorld({ isCapping: true, maxSeats: 1 });
    const { latestOf } = world.episodes;
    // The host names no life of the program, so what an earlier daemon stored of it is read, once it runs.
    world.episodes.latestOf = (seat: SeatName): ReturnType<typeof latestOf> => {
      if (world.launcher.processes.length > 0) {
        throw new Error("disk I/O error");
      }
      return latestOf(seat);
    };

    const failed = await world.seats.spawn(spawnRequest("eli-1"));

    expect(failed).toEqual({ ok: false, error: { kind: "launchFailed", reason: "disk I/O error" } });
    const [attempt] = world.launcher.processes;
    expect(attempt?.signals).toEqual(["SIGKILL"]);
    expect(world.isTokenLive(attempt?.spec.owner.token ?? "")).toBe(false);
    expect(world.seats.list()).toEqual([]);
    expect(world.scopes.running).toEqual([]);
    world.episodes.latestOf = latestOf;
    await world.spawned(spawnRequest("eli-1"));
  });
});

describe("a store that fails before an automatic restoration's program starts", () => {
  test("fails the launch with nothing started, and releases the name, the slot and the prepared scope", async () => {
    const unreadable = (): never => {
      throw new Error("disk I/O error");
    };
    const stores = {
      "whether the restoration is still pending": { isRecoveryPending: unreadable },
      "the scope it starts in": { isRecoveryPending: () => true, recordRecoveryScope: unreadable },
    };
    for (const [asked, recovery] of Object.entries(stores)) {
      const world = createSeatWorld({ isCapping: true, maxSeats: 1, recovery });

      const failed = await world.seats.spawn(spawnRequest("eli-1", { recoveryAttempt: "attempt-1" }));

      expect(failed, asked).toEqual({ ok: false, error: { kind: "launchFailed", reason: "disk I/O error" } });
      expect(world.launcher.processes, asked).toEqual([]);
      expect(world.seats.list(), asked).toEqual([]);
      expect(world.scopes.running, asked).toEqual([]);
      await world.spawned(spawnRequest("eli-1"));
    }
  });
});

describe("a launch its launcher gave up on and that started its program after all", () => {
  test("has its scope stopped again once that program was killed, so nothing it started runs on", async () => {
    const world = createSeatWorld({ isCapping: true });
    const late = Promise.withResolvers<void>();
    const reason = "no answer in time";
    world.launcher.spawn = (): Promise<Result<never, ProcessSpawnFailure>> =>
      Promise.resolve(err({ kind: "launchFailed", reason, lateEnd: late.promise }));

    const failed = await world.seats.spawn(spawnRequest("eli-1"));
    expect(failed).toEqual({ ok: false, error: { kind: "launchFailed", reason } });
    expect(world.scopes.running).toEqual([]);
    const [scope] = world.scopes.stops;
    if (scope === undefined) {
      throw new Error("the failed launch stopped no scope");
    }
    // The program started late makes the scope, and leaves a worker in it as it is killed.
    world.scopes.seedSurvivor(scope);
    late.resolve();
    await until(() => world.scopes.running.length === 0);
    expect(world.scopes.stops).toEqual([scope, scope]);
  });
});

describe("failed spawn scope cleanup that never succeeds", () => {
  test("a capped launch failure that exhausts retries still frees the name", async () => {
    const world = createSeatWorld({ isCapping: true });
    world.scopes.failNextStops(STOP_ATTEMPT_LIMIT);
    world.launcher.failNextSpawn("no pty");
    const result = await world.seats.spawn(spawnRequest("eli-1"));
    expect(result.ok).toBe(false);
    await until(() => world.scopes.stops.length === 1);
    await runStopRetries(world, STOP_ATTEMPT_LIMIT);
    // Even after its retries run out the name is freed, though the cgroup may remain.
    expect(world.seats.list()).toEqual([]);
    expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual(expect.objectContaining({ ok: true }));
  });
});
