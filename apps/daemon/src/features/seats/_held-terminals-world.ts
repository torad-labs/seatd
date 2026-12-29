import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import { createProcessSignalsMemory, type ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { BuildIdentity } from "@seatd/protocol/build-identity";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { createHeldTerminals, DEFAULT_HOLDING_LIMITS, type HeldTerminals } from "./held-terminals.service.ts";
import type { SeatExit } from "./seat.types.ts";
import type { ProcessSpec, SeatProcess } from "./seat-launcher.port.ts";
import {
  createTerminalHolderMemory,
  type MemoryTerminal,
  type TerminalHolderMemory,
} from "./terminal-holder.memory.ts";
import type { TerminalReplay } from "./terminal-holder.port.ts";

/*
 * The seat processes the terminal holder keeps, over the memory holder, a manual clock and a memory
 * logger, as the held terminals' tests drive them (docs/architecture.md section 6).
 */

const SPAWN_SIZE = { cols: 80, rows: 24 };
/** Enough turns of the microtask queue for an answer to pass through every await between it and its waiter. */
const MICROTASK_TURNS = 20;

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`${raw} is not absolute`);
  }
  return parsed.value;
}

/** What the seats' side heard from the holding, in order. */
interface Heard {
  readonly stops: number[];
  readonly endings: SeatProcess[];
  readonly rebuilds: { readonly process: SeatProcess; readonly replay: TerminalReplay }[];
  /** Whether each holder that answered after a drop was a new one. */
  readonly answers: boolean[];
}

/** What a world's memory holder says in its welcome. */
interface WorldOptions {
  /** The pid its welcome names it by, `HOLDER_PID` unless a test names another. */
  readonly holderPid?: number;
  /** The build its welcome names, or none, as an older holder's. */
  readonly build?: BuildIdentity;
}

/** The pid the memory holder's first life names itself by. */
export const HOLDER_PID = 500;
export const encoder = new TextEncoder();
export const decoder = new TextDecoder();
export const HUNG_UP_UNSEEN: SeatExit = { code: undefined, signal: undefined };
/** Ten retries a quarter of a second apart fill the reconnect window. */
export const RETRIES_IN_THE_WINDOW: number =
  DEFAULT_HOLDING_LIMITS.reconnectWindowMs / DEFAULT_HOLDING_LIMITS.retryMs;

export function specFor(seat: string): ProcessSpec {
  const name = parseSeatName(seat);
  if (!name.ok) {
    throw new Error(`${seat} is not a seat name`);
  }
  return {
    executable: absolute("/usr/bin/claude"),
    args: ["--resume", "abc"],
    cwd: absolute("/work"),
    env: Object.fromEntries([
      ["HOME", "/home/tester"],
      ["TERM", "screen"],
    ]),
    size: SPAWN_SIZE,
    scope: undefined,
    owner: { seat: name.value, token: `token-of-${seat}`, isShell: false },
  };
}

export interface World {
  readonly clock: ManualClock;
  readonly logger: MemoryLogger;
  readonly holder: TerminalHolderMemory;
  readonly holding: HeldTerminals;
  readonly heard: Heard;
  /** The host's processes, the holder's own among them, running from the start under `HOLDER_PID`. */
  readonly processes: ProcessSignalsMemory;
}

/** A daemon's held terminals over a memory holder, whose welcome names `options.holderPid` and `options.build`. */
export function createWorld(options: WorldOptions = {}): World {
  const { holderPid = HOLDER_PID } = options;
  const clock = createManualClock();
  const logger = createMemoryLogger();
  const holder = createTerminalHolderMemory({
    firstPid: 7000,
    holderPid,
    replayBytes: 1024,
    now: () => clock.now(),
    build: options.build,
  });
  const processes = createProcessSignalsMemory();
  processes.run(holderPid);
  const holding = createHeldTerminals({ holder, clock, logger, limits: DEFAULT_HOLDING_LIMITS, processes });
  const heard: Heard = { stops: [], endings: [], rebuilds: [], answers: [] };
  holding.listen({
    stopping: (): void => {
      heard.stops.push(clock.monotonicMs());
    },
    ending: (process: SeatProcess): void => {
      heard.endings.push(process);
    },
    rebuilt: (process: SeatProcess, replay: TerminalReplay): void => {
      heard.rebuilds.push({ process, replay });
    },
    answered: (answered: { readonly isNew: boolean }): void => {
      heard.answers.push(answered.isNew);
    },
  });
  return {
    clock,
    logger,
    holder,
    holding,
    heard,
    processes,
  };
}

/** Lets every answer already given reach its waiter. */
export async function settle(): Promise<void> {
  for (let turn = 0; turn < MICROTASK_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

export async function connected(options: WorldOptions = {}): Promise<World> {
  const world = createWorld(options);
  const taken = await world.holding.takeOver();
  if (!taken.ok) {
    throw new Error(taken.error.reason);
  }
  return world;
}

export async function spawned(world: World, seat: string): Promise<{ process: SeatProcess; read: string[] }> {
  const started = await world.holding.launcher.spawn(specFor(seat));
  if (!started.ok) {
    throw new Error(started.error.reason);
  }
  const read: string[] = [];
  started.value.onData((chunk: Uint8Array) => {
    read.push(decoder.decode(chunk));
  });
  return { process: started.value, read };
}

export function terminalOf(world: World, pid: number): MemoryTerminal {
  const terminal = world.holder.terminals.find((held) => held.pid === pid);
  if (terminal === undefined) {
    throw new Error(`the holder holds no terminal for ${pid}`);
  }
  return terminal;
}

/** Whether the process's exit has come, and which. */
export function exitOf(process: SeatProcess): { exit: SeatExit | undefined; error?: unknown } {
  const seen: { exit: SeatExit | undefined; error?: unknown } = { exit: undefined };
  void process.exited.then(
    (exit) => {
      seen.exit = exit;
    },
    (error: unknown) => {
      seen.error = error;
      reportError(error);
    },
  );
  return seen;
}

/** Advances through one retry, and lets its connect answer. */
export async function retry(world: World, ms: number): Promise<void> {
  world.clock.advance(ms);
  await settle();
}

export function warnings(logger: MemoryLogger, message: string): number {
  return logger.lines().filter((line) => line.level === "warn" && line.message === message).length;
}
