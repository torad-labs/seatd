import { describe, expect, test } from "bun:test";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock } from "@seatd/host/manual-clock.memory";
import { ok } from "#kernel/result.ts";
import type { SpawnOrder, TerminalExit, TerminalSignal, TerminalSpec } from "./terminal.types.ts";
import { createMemoryTerminalLauncher, type MemoryTerminal } from "./terminal-launcher.memory.ts";
import type { LaunchedTerminal, TerminalOutput } from "./terminal-launcher.port.ts";
import { createTerminalTable, type TerminalTable } from "./terminal-table.service.ts";

/* Audit 3 #11: partial-failure resilience in closeAll() and killRemaining(). */

const STARTED_AT = 1_700_000_000_000;
const REPLAY_BYTES = 1024;
const HUNG_UP: TerminalExit = { code: undefined, signal: "SIGHUP" };
const KILLED: TerminalExit = { code: undefined, signal: "SIGKILL" };
const ORDER: SpawnOrder = {
  argv: ["sh", "-c", "cat"],
  cwd: "/tmp",
  env: Object.fromEntries([["HOME", "/tmp"]]),
  size: { cols: 80, rows: 24 },
  terminalName: "xterm-256color",
  tag: { seat: "resilience" },
};

interface ThrowingHarness {
  readonly table: TerminalTable;
  readonly logger: MemoryLogger;
  readonly exits: { readonly id: number; readonly exit: TerminalExit }[];
  readonly terminals: readonly [MemoryTerminal, MemoryTerminal, MemoryTerminal];
}

function wrapFailingTerminal(launched: LaunchedTerminal, failureMode: "close" | "signal"): LaunchedTerminal {
  if (failureMode === "close") {
    return {
      ...launched,
      close: (): void => {
        throw new Error("EBADF: master already closed");
      },
    };
  }
  return {
    ...launched,
    signal: (signal: TerminalSignal): void => {
      throw new Error(`ESRCH: cannot deliver ${signal}`);
    },
  };
}

async function createThrowingHarness(options: {
  readonly isHangupIgnored: boolean;
  readonly failureMode: "close" | "signal";
}): Promise<ThrowingHarness> {
  const baseLauncher = createMemoryTerminalLauncher({ isHangupIgnored: options.isHangupIgnored });
  const logger = createMemoryLogger();
  let launchCount = 0;
  const table = createTerminalTable({
    clock: createManualClock(STARTED_AT),
    logger,
    replayBytes: REPLAY_BYTES,
    launcher: {
      launch: async (spec: TerminalSpec, output: TerminalOutput) => {
        launchCount += 1;
        const launched = await baseLauncher.launch(spec, output);
        if (!launched.ok || launchCount !== 1) {
          return launched;
        }
        return ok(wrapFailingTerminal(launched.value, options.failureMode));
      },
    },
  });
  const exits: { readonly id: number; readonly exit: TerminalExit }[] = [];
  table.observe({
    chunkRead: (): void => undefined,
    exited: (id: number, exit: TerminalExit): void => {
      exits.push({ id, exit });
    },
  });
  await table.spawn(ORDER);
  await table.spawn(ORDER);
  await table.spawn(ORDER);
  const [first, second, third] = baseLauncher.launched;
  if (first === undefined || second === undefined || third === undefined) {
    throw new Error("expected three launched terminals");
  }
  return { table, logger, exits, terminals: [first, second, third] };
}

describe("closeAll partial-failure resilience", () => {
  test("logs and continues closing remaining terminals when one terminal's close throws", async () => {
    const rig = await createThrowingHarness({ isHangupIgnored: false, failureMode: "close" });
    const [first, second, third] = rig.terminals;
    rig.table.closeAll();
    expect(second.isClosed).toBe(true);
    expect(third.isClosed).toBe(true);
    first.exit(HUNG_UP);
    await rig.table.allExited();
    expect(rig.exits).toEqual([
      { id: 2, exit: HUNG_UP },
      { id: 3, exit: HUNG_UP },
      { id: 1, exit: HUNG_UP },
    ]);
    expect(
      rig.logger
        .lines()
        .some(
          (line): boolean =>
            line.level === "warn" && line.message === "closing a terminal failed" && line.fields?.id === 1,
        ),
    ).toBe(true);
  });
});

describe("killRemaining partial-failure resilience", () => {
  test("logs and continues signaling remaining terminals when one terminal's signal throws", async () => {
    const rig = await createThrowingHarness({ isHangupIgnored: true, failureMode: "signal" });
    const [first, second, third] = rig.terminals;
    rig.table.closeAll();
    rig.table.killRemaining();
    expect(second.signals).toEqual(["SIGKILL"]);
    expect(third.signals).toEqual(["SIGKILL"]);
    first.exit(KILLED);
    await rig.table.allExited();
    expect(rig.exits).toEqual([
      { id: 2, exit: KILLED },
      { id: 3, exit: KILLED },
      { id: 1, exit: KILLED },
    ]);
    expect(
      rig.logger
        .lines()
        .some(
          (line): boolean =>
            line.level === "warn" &&
            line.message === "signaling a terminal failed" &&
            line.fields?.id === 1 &&
            line.fields?.signal === "SIGKILL",
        ),
    ).toBe(true);
  });
});
