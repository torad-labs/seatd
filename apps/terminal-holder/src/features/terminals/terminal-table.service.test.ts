import { describe, expect, test } from "bun:test";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import type { SpawnOrder, TerminalExit, TerminalSpec } from "./terminal.types.ts";
import {
  createMemoryTerminalLauncher,
  type MemoryLauncherOptions,
  type MemoryTerminal,
  type MemoryTerminalLauncher,
} from "./terminal-launcher.memory.ts";
import type { TerminalOutput } from "./terminal-launcher.port.ts";
import { createTerminalTable, type TerminalTable } from "./terminal-table.service.ts";

/* Doc 20 section 2: the terminal table, over terminals in memory. */

const STARTED_AT = 1_700_000_000_000;
const UNHELD_ID = 9;
const REPLAY_BYTES = 1024;
const EXIT_GRACE_MS = 250;
const EXITED_ZERO: TerminalExit = { code: 0, signal: undefined };
const HUNG_UP: TerminalExit = { code: undefined, signal: "SIGHUP" };
const KILLED: TerminalExit = { code: undefined, signal: "SIGKILL" };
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

function harness(options: MemoryLauncherOptions = {}): Harness {
  const clock = createManualClock(STARTED_AT);
  const launcher = createMemoryTerminalLauncher(options);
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

describe("spawning", () => {
  test("starts the process as ordered, numbers terminals from 1, and keeps the tag and the start time", async () => {
    const rig = harness();
    const first = await spawned(rig);
    const second = await spawned(rig);
    expect([first.id, second.id]).toEqual([1, 2]);
    expect(first.terminal.spec.argv).toEqual(ORDER.argv);
    expect(rig.table.snapshot()[0]).toMatchObject({
      id: 1,
      pid: first.terminal.pid,
      tag: ORDER.tag,
      spawnedAt: STARTED_AT,
    });
  });

  test("a launch the system refuses starts nothing and says why", async () => {
    const rig = harness();
    rig.launcher.refuseNext("no such file or directory");
    expect(await rig.table.spawn(ORDER)).toEqual({
      ok: false,
      error: { reason: "no such file or directory" },
    });
    expect(rig.table.snapshot()).toEqual([]);
  });
});

describe("output and exits", () => {
  test("each chunk goes to the observer and into the replay, and the offset counts it", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    terminal.emit("hello");
    expect(rig.reported).toEqual([{ kind: "chunk", id, text: "hello" }]);
    expect(rig.table.snapshot()[0]?.offset).toBe("hello".length);
  });

  test("an exit waits for the terminal's last output, so a chunk written just before it comes first", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    terminal.exit(EXITED_ZERO);
    await nextTurn();
    terminal.emit("last words");
    terminal.endOutput();
    expect(rig.reported).toEqual([
      { kind: "chunk", id, text: "last words" },
      { kind: "exit", id, exit: EXITED_ZERO },
    ]);
    expect(rig.table.snapshot()[0]?.exit).toEqual(EXITED_ZERO);
  });

  test("a terminal a descendant keeps open holds the exit back only for the grace", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    terminal.exit(EXITED_ZERO);
    await nextTurn();
    expect(rig.reported).toEqual([]);
    rig.clock.advance(EXIT_GRACE_MS);
    expect(rig.reported).toEqual([{ kind: "exit", id, exit: EXITED_ZERO }]);
  });

  test("with no observer, output goes to the replay only", async () => {
    const rig = harness();
    const { terminal } = await spawned(rig);
    rig.table.observe(undefined);
    terminal.emit("unseen");
    expect(rig.reported).toEqual([]);
    expect(rig.table.snapshot()[0]?.replay.entries).toHaveLength(1);
  });
});

describe("what a controller asks of a terminal", () => {
  test("a write and a resize reach the terminal, and the resize is in the snapshot and the replay", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    const wide = { cols: 120, rows: 40 };
    expect(rig.table.write(id, new TextEncoder().encode("ls\r")).ok).toBe(true);
    expect(rig.table.resize(id, wide).ok).toBe(true);
    expect(terminal.written.map((bytes: Uint8Array): string => textDecoder.decode(bytes))).toEqual(["ls\r"]);
    expect(terminal.sizes).toEqual([wide]);
    expect(rig.table.snapshot()[0]?.size).toEqual(wide);
    expect(rig.table.snapshot()[0]?.replay.entries).toEqual([{ kind: "resize", size: wide }]);
  });

  test("a signal reaches a running process, and is refused once the process has ended", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    expect(rig.table.signal(id, "SIGINT").ok).toBe(true);
    terminal.exit(EXITED_ZERO);
    await nextTurn();
    expect(rig.table.signal(id, "SIGTERM").ok).toBe(false);
    expect(terminal.signals).toEqual(["SIGINT"]);
  });

  test("a terminal the table does not hold is refused", () => {
    const rig = harness();
    expect(rig.table.write(UNHELD_ID, new Uint8Array())).toMatchObject({ ok: false });
    expect(rig.table.resize(UNHELD_ID, ORDER.size)).toMatchObject({ ok: false });
    expect(rig.table.release(UNHELD_ID)).toMatchObject({ ok: false });
  });
});

describe("release", () => {
  test("closes a running terminal and forgets it, and its exit is never reported", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    expect(rig.table.release(id).ok).toBe(true);
    await nextTurn();
    expect(terminal.isClosed).toBe(true);
    expect(rig.table.snapshot()).toEqual([]);
    expect(rig.reported).toEqual([]);
  });

  test("forgets a terminal whose process has ended", async () => {
    const rig = harness();
    const { id, terminal } = await spawned(rig);
    terminal.exit(EXITED_ZERO);
    terminal.endOutput();
    await nextTurn();
    expect(rig.table.release(id).ok).toBe(true);
    expect(rig.table.snapshot()).toEqual([]);
  });
});

describe("stopping", () => {
  test("closing every terminal hangs each process up, reports each exit, and starts nothing more", async () => {
    const rig = harness();
    const first = await spawned(rig);
    const second = await spawned(rig);
    rig.table.closeAll();
    await rig.table.allExited();
    expect(rig.reported).toEqual([
      { kind: "exit", id: first.id, exit: HUNG_UP },
      { kind: "exit", id: second.id, exit: HUNG_UP },
    ]);
    expect(await rig.table.spawn(ORDER)).toMatchObject({
      ok: false,
      error: { reason: expect.stringContaining("stopping") },
    });
  });

  test("a process that ignores the hangup ends at SIGKILL", async () => {
    const rig = harness({ isHangupIgnored: true });
    const { id, terminal } = await spawned(rig);
    rig.table.closeAll();
    await nextTurn();
    expect(rig.reported).toEqual([]);
    rig.table.killRemaining();
    await rig.table.allExited();
    expect(terminal.signals).toEqual(["SIGKILL"]);
    expect(rig.reported).toEqual([{ kind: "exit", id, exit: KILLED }]);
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
