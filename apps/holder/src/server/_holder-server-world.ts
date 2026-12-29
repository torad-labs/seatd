import { encodeHello, encodeSpawn } from "@seatd/holder-protocol/holder-encoders";
import type {
  HolderIdentity,
  HolderMessage,
  SpawnFields,
} from "@seatd/holder-protocol/holder-messages.types";
import {
  EXACT_STOP_CAPABILITY,
  HOLDER_PROTOCOL_VERSION,
  OUTPUT_GAP_CAPABILITY,
  TERMINAL_WAIT_CAPABILITY,
} from "@seatd/holder-protocol/holder-protocol";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { BuildIdentity } from "@seatd/protocol/build-identity";
import {
  createMemoryTerminalLauncher,
  type MemoryLauncherOptions,
  type MemoryTerminal,
  type MemoryTerminalLauncher,
} from "#features/terminals/terminal-launcher.memory.ts";
import { createTerminalTable, type TerminalTable } from "#features/terminals/terminal-table.service.ts";
import { connectPeer, type MemoryPeer, UNLIMITED_ROOM } from "./_memory-transport.ts";
import { createHolderServer, type HolderServer } from "./holder-server.service.ts";

/* A holder in memory: its table over memory terminals, its server, and controllers on memory sockets. */

export const TOKEN = "holder-token-for-tests";
export const STARTED_AT = 1_700_000_000_000;
export const REPLAY_BYTES = 1024;
/** What this holder advertises: a holder whose evidence proves input waits, as Linux's does, and that stops exactly. */
export const CAPABILITIES: readonly string[] = [
  TERMINAL_WAIT_CAPABILITY,
  EXACT_STOP_CAPABILITY,
  OUTPUT_GAP_CAPABILITY,
];
export const IDENTITY: HolderIdentity = { pid: 4242, instance: "holder-instance", startedAt: STARTED_AT };
/** The build this holder names in its welcome. */
export const BUILD: BuildIdentity = {
  kind: "built",
  version: "0.2.0",
  commit: "a054e54",
  dirty: false,
  bun: "1.4.5",
  id: "holder-build",
};
export const SPAWN: SpawnFields = {
  request: 1,
  argv: ["sh", "-c", "cat"],
  cwd: "/tmp",
  env: Object.fromEntries([["HOME", "/tmp"]]),
  cols: 80,
  rows: 24,
  terminalName: "xterm-256color",
  tag: { seat: "alpha" },
};

export interface HolderWorld {
  readonly clock: ManualClock;
  readonly logger: MemoryLogger;
  readonly launcher: MemoryTerminalLauncher;
  readonly table: TerminalTable;
  readonly server: HolderServer;
}

export interface HolderWorldOptions extends MemoryLauncherOptions {
  /** What the holder advertises. Default `CAPABILITIES`. */
  readonly capabilities?: readonly string[] | undefined;
  readonly maxTerminalUnsentBytes?: number | undefined;
  readonly roundRobinQuantumBytes?: number | undefined;
}

export function holderWorld(options: HolderWorldOptions = {}): HolderWorld {
  const clock = createManualClock(STARTED_AT);
  const logger = createMemoryLogger();
  const launcher = createMemoryTerminalLauncher(options);
  const table = createTerminalTable({ launcher, clock, logger, replayBytes: REPLAY_BYTES });
  const server = createHolderServer({
    table,
    clock,
    logger,
    token: TOKEN,
    protocol: HOLDER_PROTOCOL_VERSION,
    capabilities: options.capabilities ?? CAPABILITIES,
    identity: IDENTITY,
    build: BUILD,
    replayBytes: REPLAY_BYTES,
    maxTerminalUnsentBytes: options.maxTerminalUnsentBytes,
    roundRobinQuantumBytes: options.roundRobinQuantumBytes,
  });
  return { clock, logger, launcher, table, server };
}

/** A controller that has said `hello` with the right token. */
export function controller(world: HolderWorld, room: number = UNLIMITED_ROOM): MemoryPeer {
  const peer = connectPeer(world.server, room);
  peer.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities: [] }));
  return peer;
}

/** A controller that has said `hello` with the right token and offered exactly `capabilities`. */
export function controllerOffering(world: HolderWorld, capabilities: readonly string[]): MemoryPeer {
  const peer = connectPeer(world.server, UNLIMITED_ROOM);
  peer.say(encodeHello({ protocol: HOLDER_PROTOCOL_VERSION, token: TOKEN, capabilities }));
  return peer;
}

/** Spawns through the controller and gives the memory terminal it started. */
export async function spawnThrough(
  world: HolderWorld,
  peer: MemoryPeer,
  options: { readonly request?: number } = {},
): Promise<MemoryTerminal> {
  peer.say(encodeSpawn({ ...SPAWN, request: options.request ?? SPAWN.request }));
  await nextTurn();
  const terminal = world.launcher.launched.at(-1);
  if (terminal === undefined) {
    throw new Error("the spawn launched nothing");
  }
  return terminal;
}

/** The kinds of what the holder wrote, in order, which is what most ordering assertions read. */
export function kindsOf(messages: readonly HolderMessage[]): HolderMessage["kind"][] {
  return messages.map((message: HolderMessage): HolderMessage["kind"] => message.kind);
}

/** Lets a process's exit, which settles a promise, reach the table. */
export async function nextTurn(): Promise<void> {
  await Promise.resolve();
}
