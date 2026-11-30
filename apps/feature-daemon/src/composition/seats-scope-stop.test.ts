import { describe, expect, test } from "bun:test";
import type { ScopeStopOutcome } from "#features/seats/seat-scopes.port.ts";
import type { ScopeName } from "#kernel/scope-name.ts";
import { createSeatWorld, seatNamed, spawnRequest, until } from "./_seat-world.ts";

const SCOPE_STOP_RETRY_MS = 2000;

describe("runScopeStop rejection handling", () => {
  test("a rejecting scopes.stop does not crash or wedge a seat in killing, and retries cleanly", async () => {
    const world = createSeatWorld({ isCapping: true });
    const seat = await world.spawned(spawnRequest("eli-1"));
    const originalStop = world.scopes.stop;
    let calls = 0;
    world.scopes.stop = (scope: ScopeName, leader?: number): Promise<ScopeStopOutcome> => {
      calls += 1;
      if (calls === 1) {
        return Promise.reject(new Error("dbus connection reset"));
      }
      return originalStop(scope, leader);
    };

    const killing = world.seats.kill(seatNamed("eli-1"));
    await until(() => calls === 1);
    expect(world.logger.lines().some((line) => line.message === "stopping a seat's scope threw")).toBe(true);

    world.clock.advance(SCOPE_STOP_RETRY_MS);
    const killed = await killing;
    expect(killed.ok).toBe(true);
    await until(() => !world.seats.isAlive(seatNamed("eli-1")));
    expect(calls).toBe(2);
    expect(seat.pid).toBeGreaterThan(0);
  });
});
