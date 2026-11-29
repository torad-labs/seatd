import { describe, expect, test } from "bun:test";
import { SESSION_CAPABILITIES } from "#adapters/session-containment/seat-scopes.adapter.ts";
import { createSeatWorld, seatNamed, spawnRequest } from "./_seat-world.ts";

/*
 * What a seat gets where its host's containment cannot hold a cap (.dev/plans/macos-support, milestones 04 and 10:
 * the capabilities are session containment's own, as a Mac's daemon has them), over the
 * real seat service wired as the root wires it: a spawn that asks such a cap of its own seat is refused with the
 * cap's name, and the daemon's own caps for every seat are left out of each scope, said once at start. Where every
 * cap is held, as on Linux, neither happens.
 */

/** 512 MiB, a memory cap a spawn asks of its own seat. */
const ASKED_MEMORY_MAX = 536_870_912;
const ASKED_TASKS = 64;
/** The world's own caps for every seat (`_seat-world-parts.ts`), which a host that holds nothing leaves out. */
const DEFAULT_MEMORY_CAPS: readonly string[] = ["memoryHigh", "memoryMax", "memorySwapMax"];

describe("a host whose containment holds no cap", () => {
  test("refuses a spawn that asks a cap of its own seat, naming every such cap, before anything is minted", async () => {
    const world = createSeatWorld({ isCapping: true, capabilities: SESSION_CAPABILITIES });
    const refused = await world.seats.spawn(
      spawnRequest("eli-1", { limits: { memoryMax: ASKED_MEMORY_MAX, tasksMax: ASKED_TASKS } }),
    );
    expect(refused).toEqual({
      ok: false,
      error: { kind: "capNotHeld", reason: expect.stringContaining("memoryMax, tasksMax") },
    });
    expect(world.seats.isNameHeld(seatNamed("eli-1"))).toBe(false);
    expect(world.launcher.processes).toHaveLength(0);
    expect(world.scopes.running).toEqual([]);
  });

  test("starts a seat that asks no cap of its own, in a scope prepared without the daemon's caps", async () => {
    const world = createSeatWorld({ isCapping: true, capabilities: SESSION_CAPABILITIES });
    await world.spawned(spawnRequest("eli-1"));
    expect(world.scopes.running).toHaveLength(1);
    expect(world.scopes.limitsPrepared).toEqual([{}]);
  });

  test("says once at start which of the daemon's caps it leaves out", async () => {
    const world = createSeatWorld({ isCapping: true, capabilities: SESSION_CAPABILITIES });
    await world.spawned(spawnRequest("eli-1"));
    await world.spawned(spawnRequest("eli-2"));
    const notices = world.logger.lines().filter((line) => line.message.includes("cannot hold these caps"));
    expect(notices).toEqual([
      { level: "warn", message: expect.any(String), fields: { caps: DEFAULT_MEMORY_CAPS } },
    ]);
  });
});

describe("a host whose containment holds every cap", () => {
  test("starts a seat that asks a cap of its own, under it, and says nothing of caps at start", async () => {
    const world = createSeatWorld({ isCapping: true });
    await world.spawned(spawnRequest("eli-1", { limits: { memoryMax: ASKED_MEMORY_MAX } }));
    expect(world.scopes.limitsPrepared).toEqual([
      { memoryHigh: "4G", memoryMax: String(ASKED_MEMORY_MAX), memorySwapMax: "1G" },
    ]);
    expect(world.logger.lines().filter((line) => line.message.includes("cannot hold"))).toEqual([]);
  });
});
