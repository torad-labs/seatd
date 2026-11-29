import { describe, expect, test } from "bun:test";
import { createSeatWorld, seatNamed, spawnRequest, until } from "./_seat-world.ts";

/*
 * A spawn whose launcher answers in a later turn, as a terminal held by the terminal holder does
 * (20-terminal-holder.md section 6.1), over the real seat service wired as the daemon root wires it.
 */

const SHUTDOWN_DEADLINE_MS = 5000;

describe("a spawn waits for its launcher", () => {
  test("the seat holds its name while spawning and goes live when the launcher answers", async () => {
    const world = createSeatWorld();
    const held = world.launcher.holdNextSpawn();
    const pending = world.seats.spawn(spawnRequest("eli-1"));
    await until(() => world.seats.isAlive(seatNamed("eli-1")));

    expect(world.launcher.processes).toEqual([]);
    expect(await world.seats.spawn(spawnRequest("eli-1"))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: seatNamed("eli-1") },
    });

    held.answer();
    const spawned = await pending;
    if (!spawned.ok) {
      throw new Error(`the held spawn failed: ${JSON.stringify(spawned.error)}`);
    }
    expect(spawned.value.pid).toBe(world.processOf(spawned.value).pid);
    expect(world.isTokenLive(spawned.value.token)).toBe(true);
    expect(spawned.value.episode).toBeDefined();
    expect(world.stampOf(spawned.value.episode)).toBeUndefined();
  });

  test("a launcher that refuses after the wait fails the spawn and frees the name", async () => {
    const world = createSeatWorld();
    const held = world.launcher.holdNextSpawn();
    const pending = world.seats.spawn(spawnRequest("eli-1"));
    await until(() => world.seats.isAlive(seatNamed("eli-1")));

    world.launcher.failNextSpawn("the terminal holder is unreachable");
    held.answer();

    expect(await pending).toEqual({
      ok: false,
      error: { kind: "launchFailed", reason: "the terminal holder is unreachable" },
    });
    expect(world.seats.isAlive(seatNamed("eli-1"))).toBe(false);
    await world.spawned(spawnRequest("eli-1"));
  });
});

describe("a drain while a spawn waits", () => {
  test("a drain begun while a seat is spawning ends it once its launcher answers", async () => {
    const world = createSeatWorld();
    const held = world.launcher.holdNextSpawn();
    const pending = world.seats.spawn(spawnRequest("eli-1"));
    await until(() => world.seats.isAlive(seatNamed("eli-1")));

    const drained = world.seats.drain({ deadlineMs: SHUTDOWN_DEADLINE_MS });
    held.answer();
    const spawned = await pending;
    if (!spawned.ok) {
      throw new Error(`the held spawn failed: ${JSON.stringify(spawned.error)}`);
    }

    expect(await drained).toEqual({ unsettled: 0 });
    expect(world.processOf(spawned.value).signals).toEqual(["SIGKILL"]);
    expect(world.stampOf(spawned.value.episode)).toMatchObject({ reason: "daemonShutdown" });
    expect(world.isTokenLive(spawned.value.token)).toBe(false);
  });
});
