import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { nextTurn, spawned } from "./_terminal-table-world.ts";
import type { TerminalExit } from "./terminal.types.ts";
import {
  createMemoryTerminalLauncher,
  type MemoryLauncherOptions,
  type MemoryTerminalLauncher,
} from "./terminal-launcher.memory.ts";
import { createTerminalTable, type TerminalTable } from "./terminal-table.service.ts";

/* The exact stops the terminal table refuses itself, without asking the launcher. */

const UNHELD_ID = 9;
const EXITED_ZERO: TerminalExit = { code: 0, signal: undefined };

interface Harness {
  readonly launcher: MemoryTerminalLauncher;
  readonly table: TerminalTable;
}

function harness(options: MemoryLauncherOptions = {}): Harness {
  const launcher = createMemoryTerminalLauncher(options);
  const table = createTerminalTable({
    launcher,
    clock: createManualClock(0),
    logger: createMemoryLogger(),
    replayBytes: 1024,
  });
  return { launcher, table };
}

describe("an exact stop that is refused", () => {
  test("neither an unknown id nor the id of an exited terminal can deliver a signal", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    expect(await rig.table.stopExact(UNHELD_ID)).toMatchObject({ ok: false });
    expect(terminal.exactStops).toBe(0);
    expect(terminal.signals).toEqual([]);
    terminal.exit(EXITED_ZERO);
    await nextTurn();
    expect(await rig.table.stopExact(id)).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("ended") },
    });
    expect(terminal.exactStops).toBe(0);
    expect(terminal.signals).toEqual([]);
  });

  test("for a released terminal whose process still runs, is refused", async () => {
    const rig = harness({ isHangupIgnored: true });
    const { id, terminal } = await spawned(rig);
    rig.table.release(id);
    expect(await rig.table.stopExact(id)).toMatchObject({ ok: false });
    expect(terminal.exactStops).toBe(0);
  });
});
