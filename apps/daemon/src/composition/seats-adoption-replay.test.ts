import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { createProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { specFor } from "#features/seats/_held-terminals-world.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS } from "#features/seats/held-terminals.service.ts";
import { createTerminalHolderMemory } from "#features/seats/terminal-holder.memory.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { createSeatWorld, seatNamed } from "./_seat-world.ts";
import { bytes, frameOf } from "./_seats-fixtures.ts";

const FIRST_HOLDER_PID = 8000;
const HOLDER_PID = 600;
const REPLAY_BYTES = 2048;
/** The grid the seat's terminal is resized to after its spawn grid. */
const RESIZED = { cols: 120, rows: 40 };

function makeHolding(
  holder: ReturnType<typeof createTerminalHolderMemory>,
  clock: ReturnType<typeof createManualClock>,
  logger: ReturnType<typeof createMemoryLogger>,
): ReturnType<typeof createHeldTerminals> {
  const processes = createProcessSignalsMemory();
  processes.run(HOLDER_PID);
  return createHeldTerminals({
    holder,
    clock,
    logger,
    limits: DEFAULT_HOLDING_LIMITS,
    processes,
  });
}

describe("seat adoption with a throwing replay", () => {
  test("falls back to a fresh screen at replay.size without failing startup or other seats", async () => {
    const clock = createManualClock();
    const logger = createMemoryLogger();
    const holder = createTerminalHolderMemory({
      firstPid: FIRST_HOLDER_PID,
      holderPid: HOLDER_PID,
      replayBytes: REPLAY_BYTES,
      now: () => clock.now(),
    });
    const firstHolding = makeHolding(holder, clock, logger);
    await firstHolding.takeOver();
    const firstStarted = await firstHolding.launcher.spawn(specFor("lab-1"));
    const secondStarted = await firstHolding.launcher.spawn(specFor("lab-2"));
    if (!(firstStarted.ok && secondStarted.ok)) {
      throw new Error("spawn on memory holder failed");
    }
    const [firstTerminal, secondTerminal] = holder.terminals;
    if (firstTerminal === undefined || secondTerminal === undefined) {
      throw new Error("missing held terminals");
    }
    firstTerminal.emit(bytes("bad replay payload"));
    secondTerminal.emit(bytes("healthy replay"));
    firstHolding.detach();

    const world = createSeatWorld({ holding: makeHolding(holder, clock, logger) });
    for (const [name, pid] of [
      ["lab-1", firstStarted.value.pid],
      ["lab-2", secondStarted.value.pid],
    ] as const) {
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
    const clock = createManualClock();
    const logger = createMemoryLogger();
    const holder = createTerminalHolderMemory({
      firstPid: FIRST_HOLDER_PID,
      holderPid: HOLDER_PID,
      replayBytes: REPLAY_BYTES,
      now: () => clock.now(),
    });
    const firstHolding = makeHolding(holder, clock, logger);
    await firstHolding.takeOver();
    const started = await firstHolding.launcher.spawn(specFor("lab-1"));
    if (!started.ok) {
      throw new Error("spawn on memory holder failed");
    }
    started.value.resize(RESIZED);
    holder.terminals[0]?.emit(bytes("drawn after the resize"));
    firstHolding.detach();

    const world = createSeatWorld({ holding: makeHolding(holder, clock, logger) });
    world.episodes.open({
      seat: seatNamed("lab-1"),
      provider: "/usr/bin/claude",
      pid: started.value.pid,
      scope: undefined,
      startedAt: clock.now(),
      label: undefined,
      labels: NO_LABELS,
    });
    world.engines.failNextCreate("the screen library returned no handle");

    await expect(world.seats.takeOver()).resolves.toBeDefined();
    expect(world.seats.isAlive(seatNamed("lab-1"))).toBe(true);
    expect(world.screens.sizeOf(seatNamed("lab-1"))).toEqual(RESIZED);
  });
});
