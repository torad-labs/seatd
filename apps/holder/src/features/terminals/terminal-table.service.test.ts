import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { SpawnOrder, TerminalExit, TerminalSpec } from "./terminal.types.ts";
import {
  createMemoryTerminalLauncher,
  type MemoryTerminal,
  type MemoryTerminalLauncher,
} from "./terminal-launcher.memory.ts";
import type { TerminalOutput } from "./terminal-launcher.port.ts";
import { createTerminalTable, type TerminalTable } from "./terminal-table.service.ts";

/* Doc 20 section 2: the terminal table, over terminals in memory. */

const STARTED_AT = 1_700_000_000_000;
const REPLAY_BYTES = 1024;
const EXIT_GRACE_MS = 250;
const EXITED_ZERO: TerminalExit = { code: 0, signal: undefined };
const ORDER: SpawnOrder = {
  argv: ["sh", "-c", "cat"],
  cwd: "/tmp",
  env: Object.fromEntries([["HOME", "/tmp"]]),
  size: { cols: 80, rows: 24 },
  terminalName: "xterm-256color",
  tag: { seat: "alpha" },
};
const textDecoder = new TextDecoder();

type Reported =
  | { readonly kind: "chunk"; readonly id: number; readonly text: string }
  | { readonly kind: "exit"; readonly id: number; readonly exit: TerminalExit };

interface Harness {
  readonly clock: ManualClock;
  readonly launcher: MemoryTerminalLauncher;
  readonly table: TerminalTable;
  readonly reported: Reported[];
}

function harness(launcher = createMemoryTerminalLauncher()): Harness {
  const clock = createManualClock(STARTED_AT);
  const table = createTerminalTable({
    launcher,
    clock,
    logger: createMemoryLogger(),
    replayBytes: REPLAY_BYTES,
  });
  const reported: Reported[] = [];
  table.observe({
    chunkRead: (id: number, chunk: Uint8Array): void => {
      reported.push({ kind: "chunk", id, text: textDecoder.decode(chunk) });
    },
    exited: (id: number, exit: TerminalExit): void => {
      reported.push({ kind: "exit", id, exit });
    },
  });
  return { clock, launcher, table, reported };
}

async function spawned(rig: Harness): Promise<{ readonly id: number; readonly terminal: MemoryTerminal }> {
  const started = await rig.table.spawn(ORDER);
  if (!started.ok) {
    throw new Error(started.error.reason);
  }
  const terminal = rig.launcher.launched.at(-1);
  if (terminal === undefined) {
    throw new Error("nothing was launched");
  }
  return { id: started.value.id, terminal };
}

/** Lets the process's exit, which settles a promise, reach the table. */
async function nextTurn(): Promise<void> {
  await Promise.resolve();
}

describe("output and exits", () => {
  test("a terminal a descendant keeps open holds the exit back only for the grace", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    terminal.exit(EXITED_ZERO);
    await nextTurn();
    expect(rig.reported).toEqual([]);
    rig.clock.advance(EXIT_GRACE_MS - 1);
    terminal.emit("tail");
    const tail: Reported = { kind: "chunk", id, text: "tail" };
    expect(rig.reported).toEqual([tail]);
    rig.clock.advance(1);
    expect(rig.reported).toEqual([tail, { kind: "exit", id, exit: EXITED_ZERO }]);
  });
});

describe("release", () => {
  test("a process surviving release remains a controller exclusion until exit", async () => {
    const rig = harness(createMemoryTerminalLauncher({ isHangupIgnored: true }));
    const { id, terminal } = await spawned(rig);
    expect(rig.table.release(id).ok).toBe(true);
    await nextTurn();
    expect(rig.table.liveStarts().has(terminal.pid)).toBe(true);
    terminal.exit(EXITED_ZERO);
    await nextTurn();
    expect(rig.table.liveStarts().size).toBe(0);
  });

  test("releasing a live terminal suppresses its exit without losing the exit of its stopped neighbor", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    const live = await spawned(rig);
    expect(rig.table.signal(id, "SIGINT").ok).toBe(true);
    terminal.exit(EXITED_ZERO);
    await nextTurn();
    expect(rig.table.signal(id, "SIGTERM").ok).toBe(false);
    expect(terminal.signals).toEqual(["SIGINT"]);
    expect([...rig.table.liveStarts().keys()]).toEqual([live.terminal.pid]);
    expect(rig.table.release(live.id).ok).toBe(true);
    const unheld = { ok: false, error: { reason: `no terminal ${live.id} is held` } } as const;
    expect(rig.table.write(live.id, new Uint8Array())).toEqual(unheld);
    expect(rig.table.resize(live.id, ORDER.size)).toEqual(unheld);
    expect(rig.table.release(live.id)).toEqual(unheld);
    await nextTurn();
    expect(live.terminal.isClosed).toBe(true);
    expect(rig.table.snapshot().map((held) => held.id)).toEqual([id]);
    expect(rig.reported).toEqual([]);
    terminal.endOutput();
    expect(rig.reported).toEqual([{ kind: "exit", id, exit: EXITED_ZERO }]);
    expect(rig.table.release(id).ok).toBe(true);
    expect(rig.table.snapshot()).toEqual([]);
  });
});

test("stopping accounts for an allocation in flight and ends a late process before allExited", async () => {
  const launcher = createMemoryTerminalLauncher({ isHangupIgnored: true });
  const released = Promise.withResolvers<void>();
  const table = createTerminalTable({
    clock: createManualClock(STARTED_AT),
    logger: createMemoryLogger(),
    replayBytes: REPLAY_BYTES,
    launcher: {
      launch: async (spec: TerminalSpec, output: TerminalOutput) => {
        await released.promise;
        return launcher.launch(spec, output);
      },
    },
  });
  const exits: number[] = [];
  table.observe({
    chunkRead: (): void => undefined,
    exited: (id: number): void => {
      exits.push(id);
    },
  });
  const pending = table.spawn(ORDER);
  table.closeAll();
  let hasExited = false;
  const all = table.allExited().then(() => {
    hasExited = true;
  });
  await nextTurn();
  expect(hasExited).toBe(false);
  released.resolve();
  expect(await pending).toMatchObject({ ok: false, error: { reason: expect.stringContaining("stopped") } });
  await all;
  expect(table.snapshot()).toEqual([]);
  expect(launcher.launched[0]?.isClosed).toBe(true);
  expect(exits).toEqual([]);
});
