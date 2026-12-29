import { describe, expect, test } from "bun:test";
import { connected, spawned, terminalOf, type World } from "#features/seats/_held-terminals-world.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import type { SeatProcess } from "#features/seats/seat-launcher.port.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { createSeatWorld, type SeatWorld } from "./_seat-world.ts";
import { bytes, frameOf } from "./_seats-fixtures.ts";

/** The grid the seat's terminal is resized to after its spawn grid. */
const RESIZED = { cols: 120, rows: 40 };

/** The seats of the next daemon over what `previous` held, with the open episode of each process it kept, by name. */
function nextDaemonOver(previous: World, kept: Readonly<Record<string, SeatProcess>>): SeatWorld {
  const { holder, clock, logger, processes } = previous;
  const holding = createHeldTerminals({ holder, clock, logger, limits: DEFAULT_HOLDING_LIMITS, processes });
  const world = createSeatWorld({ holding });
  for (const [name, { pid }] of Object.entries(kept)) {
    world.episodes.open({
      seat: seatNamed(name),
      provider: "/usr/bin/claude",
      pid,
      scope: undefined,
      startedAt: clock.now(),
      label: undefined,
      labels: NO_LABELS,
    });
  }
  return world;
}

describe("seat adoption with a throwing replay", () => {
  test("falls back to a fresh screen at replay.size without failing startup or other seats", async () => {
    const previous = await connected();
    const first = await spawned(previous, "lab-1");
    const second = await spawned(previous, "lab-2");
    const firstTerminal = terminalOf(previous, first.process.pid);
    firstTerminal.emit(bytes("bad replay payload"));
    terminalOf(previous, second.process.pid).emit(bytes("healthy replay"));
    previous.holding.detach();

    const world = nextDaemonOver(previous, { "lab-1": first.process, "lab-2": second.process });
    world.engines.breakNextFeed();

    await expect(world.seats.takeOver()).resolves.toBeDefined();
    expect(world.seats.isAlive(seatNamed("lab-1"))).toBe(true);
    expect(world.seats.isAlive(seatNamed("lab-2"))).toBe(true);
    expect(frameOf(world, seatNamed("lab-2"))).toContain("healthy replay");
    firstTerminal.emit(bytes("live after fallback"));
    expect(frameOf(world, seatNamed("lab-1"))).toContain("live after fallback");
  });
});

describe("seat adoption with a replay that cannot be restored", () => {
  test("opens a clean screen at the size the terminal was last resized to, not the size it was spawned at", async () => {
    const previous = await connected();
    const { process } = await spawned(previous, "lab-1");
    process.resize(RESIZED);
    terminalOf(previous, process.pid).emit(bytes("drawn after the resize"));
    previous.holding.detach();

    const world = nextDaemonOver(previous, { "lab-1": process });
    world.engines.failNextCreate("the screen library returned no handle");

    await expect(world.seats.takeOver()).resolves.toBeDefined();
    expect(world.seats.isAlive(seatNamed("lab-1"))).toBe(true);
    expect(world.screens.sizeOf(seatNamed("lab-1"))).toEqual(RESIZED);
  });
});
