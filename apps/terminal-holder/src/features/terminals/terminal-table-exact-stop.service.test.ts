import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import type { SpawnOrder, TerminalExit } from "./terminal.types.ts";
import {
  createMemoryTerminalLauncher,
  type MemoryLauncherOptions,
  type MemoryTerminal,
  type MemoryTerminalLauncher,
} from "./terminal-launcher.memory.ts";
import { createTerminalTable, type TerminalTable } from "./terminal-table.service.ts";

/* Exact stop in the terminal table: it asks the launcher to kill the exact process, and trusts only its answer. */

const UNHELD_ID = 9;
const EXIT_GRACE_MS = 250;
const EXITED_ZERO: TerminalExit = { code: 0, signal: undefined };
const KILLED: TerminalExit = { code: undefined, signal: "SIGKILL" };
const ORDER: SpawnOrder = {
  argv: ["sh", "-c", "cat"],
  cwd: "/tmp",
  env: Object.fromEntries([["HOME", "/tmp"]]),
  size: { cols: 80, rows: 24 },
  terminalName: "xterm-256color",
  tag: { seat: "alpha" },
};

interface Harness {
  readonly clock: ManualClock;
  readonly launcher: MemoryTerminalLauncher;
  readonly table: TerminalTable;
  readonly exits: { readonly id: number; readonly exit: TerminalExit }[];
}

function harness(options: MemoryLauncherOptions = {}): Harness {
  const clock = createManualClock(0);
  const launcher = createMemoryTerminalLauncher(options);
  const table = createTerminalTable({ launcher, clock, logger: createMemoryLogger(), replayBytes: 1024 });
  const exits: { readonly id: number; readonly exit: TerminalExit }[] = [];
  table.observe({
    chunkRead: (): void => undefined,
    exited: (id: number, exit: TerminalExit): void => {
      exits.push({ id, exit });
    },
  });
  return { clock, launcher, table, exits };
}

async function spawned(rig: Harness): Promise<{ readonly id: number; readonly terminal: MemoryTerminal }> {
  const started = await rig.table.spawn(ORDER);
  const terminal = rig.launcher.launched.at(-1);
  if (!started.ok || terminal === undefined) {
    throw new Error("nothing was launched");
  }
  return { id: started.value.id, terminal };
}

/** Lets the process's exit, which settles a promise, reach the table. */
async function nextTurn(): Promise<void> {
  await Promise.resolve();
}

describe("an exact stop that is delivered", () => {
  test("kills the process the terminal holds, and its exit is reported as the kill's", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    expect(await rig.table.stopExact(id)).toEqual({ ok: true, value: undefined });
    expect(terminal.exactStops).toBe(1);
    await nextTurn();
    rig.clock.advance(EXIT_GRACE_MS);
    expect(rig.exits).toContainEqual({ id, exit: KILLED });
  });
});

describe("an exact stop that is refused", () => {
  test("for a terminal the table does not hold, sends nothing to anything", async () => {
    const rig = harness();
    const { terminal } = await spawned(rig);
    expect(await rig.table.stopExact(UNHELD_ID)).toMatchObject({ ok: false });
    expect(terminal.exactStops).toBe(0);
    expect(terminal.signals).toEqual([]);
  });

  test("once the process has ended, never asks the launcher", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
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

describe("an exact stop the launcher cannot deliver", () => {
  test("is refused when it cannot kill by handle, and no signal by number takes its place", async () => {
    const rig = harness({ exactStop: "unsupported" });
    const { id, terminal } = await spawned(rig);
    expect(await rig.table.stopExact(id)).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("handle") },
    });
    expect(terminal.signals).toEqual([]);
    expect(terminal.isEnded).toBe(false);
  });

  test("is refused when the system refuses the kill, with the system's reason, and the process lives", async () => {
    const rig = harness({ exactStop: "refuses" });
    const { id, terminal } = await spawned(rig);
    expect(await rig.table.stopExact(id)).toEqual({
      ok: false,
      error: { reason: "the system refused the kill" },
    });
    expect(terminal.signals).toEqual([]);
    expect(terminal.isEnded).toBe(false);
  });

  test.each([
    ["throws", "the memory terminal's kill threw"],
    ["rejects", "the memory terminal's kill rejected"],
  ] as const)("is refused, never thrown, when the launcher's kill %s", async (exactStop, said) => {
    const rig = harness({ exactStop });
    const { id, terminal } = await spawned(rig);
    expect(await rig.table.stopExact(id)).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining(said) },
    });
    expect(terminal.isEnded).toBe(false);
  });
});
