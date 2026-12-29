import { describe, expect, test } from "bun:test";
import { seatNamed } from "#kernel/_seat-names.ts";
import { createSeatWorld, spawnRequest, until } from "./_seat-world.ts";
import { STOP_RETRY_DELAY_MS } from "./_seats-fixtures.ts";

describe("runScopeStop rejection handling", () => {
  test("a rejecting scopes.stop does not crash or wedge a seat in killing, and retries cleanly", async () => {
    const world = createSeatWorld({ isCapping: true });
    await world.spawned(spawnRequest("lab-1"));
    const originalStop = world.scopes.stop;
    world.scopes.stop = (): Promise<never> => {
      world.scopes.stop = originalStop;
      return Promise.reject(new Error("dbus connection reset"));
    };

    const killing = world.seats.kill(seatNamed("lab-1"));
    await until(() => world.logger.lines().some((line) => line.message === "stopping a seat's scope threw"));
    world.clock.advance(STOP_RETRY_DELAY_MS - 1);
    expect(world.scopes.running).toHaveLength(1);
    world.clock.advance(1);
    const killed = await killing;
    expect(killed.ok).toBe(true);
    await until(() => !world.seats.isAlive(seatNamed("lab-1")));
    expect(world.scopes.running).toEqual([]);
  });
});

test.each(["failed", "threw", "rejected"])(
  "an episode Stop reports false when its scope stop %s, then retries",
  async (failure) => {
    const world = createSeatWorld({ isCapping: true });
    const { episode } = await world.spawned(spawnRequest("child"));
    if (episode === undefined) {
      throw new Error("the spawned child has no episode");
    }
    const { stop } = world.scopes;
    if (failure === "failed") {
      world.scopes.failNextStops(1);
    } else {
      world.scopes.stop = (): Promise<never> => {
        if (failure === "threw") {
          throw new Error("scope stop threw");
        }
        return Promise.reject(new Error("scope stop rejected"));
      };
    }

    expect((await world.seats.killEpisode(episode)).isStopped).toBe(false);
    expect(world.scopes.running).toHaveLength(1);
    world.scopes.stop = stop;
    world.clock.advance(STOP_RETRY_DELAY_MS);
    await until(() => world.scopes.running.length === 0);
  },
);
