import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createSeatWorld, spawnRequest, until } from "./_seat-world.ts";

/*
 * A spawn whose launcher answers in a later turn, as a terminal held by the terminal holder does, over the real seat
 * service wired as the daemon root wires it.
 */

const SHUTDOWN_DEADLINE_MS = 5000;

describe("a spawn waits for its launcher", () => {
  test("a late refusal frees the name, which the retry holds until its launcher answers", async () => {
    const world = createSeatWorld();
    const first = world.launcher.holdNextSpawn();
    const refused = world.seats.spawn(spawnRequest("lab-1"));
    await until(() => world.seats.isAlive(seatNamed("lab-1")));
    world.launcher.failNextSpawn("the terminal holder is unreachable");
    first.answer();
    expect(await refused).toEqual({
      ok: false,
      error: { kind: "launchFailed", reason: "the terminal holder is unreachable" },
    });
    expect(world.seats.isAlive(seatNamed("lab-1"))).toBe(false);

    const held = world.launcher.holdNextSpawn();
    const pending = world.seats.spawn(spawnRequest("lab-1"));
    await until(() => world.seats.isAlive(seatNamed("lab-1")));

    expect(world.launcher.processes).toEqual([]);
    expect(await world.seats.spawn(spawnRequest("lab-1"))).toEqual({
      ok: false,
      error: { kind: "alreadyLive", seat: seatNamed("lab-1") },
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
});

describe("a drain while a spawn waits", () => {
  test("a drain begun while a seat is spawning ends it once its launcher answers", async () => {
    const world = createSeatWorld();
    const held = world.launcher.holdNextSpawn();
    const pending = world.seats.spawn(spawnRequest("lab-1"));
    await until(() => world.seats.isAlive(seatNamed("lab-1")));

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
