import { createMemoryLogger } from "@seatd/host/logger.memory";
import type { BuildIdentity } from "@seatd/protocol/build-identity";
import { readSeatInfoResult, type SeatInfoResult } from "@seatd/protocol/verb-seat-info";
import { openStorage, type Storage } from "#composition/daemon-storage.ts";
import { createUserManagerMemory } from "#features/daemon/user-manager.memory.ts";
import type { StoredEpisode, TerminalStamp } from "#features/seats/episode.repository.ts";
import {
  createTerminalHolderMemory,
  type MemoryTerminal,
  type TerminalHolderMemory,
} from "#features/seats/terminal-holder.memory.ts";
import type { HolderConnection, HolderEvents, TerminalSpawn } from "#features/seats/terminal-holder.port.ts";
import { absolute } from "#kernel/_seat-names.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { parseSeatName } from "#kernel/seat-name.ts";
import { awaitValue } from "./_awaits.ts";
import type { Cleanups } from "./_cleanups.ts";
import {
  type BootedDaemon,
  type BootOptions,
  bootDaemon,
  type DaemonHome,
  makeHome,
  unwrap,
} from "./_harness.ts";

/*
 * Daemons over one home whose seats run in one memory holder, through the real socket, the real screen
 * engine and the real database (docs/architecture.md section 6), and what a test reads of them.
 */

/**
 * What a test boots a daemon over a holder with: the log it reads, whether a drain's seats resume, and the
 * user manager the daemon asks at its stop.
 */
type HolderBootOptions = Pick<
  BootOptions,
  | "logger"
  | "resumeAfterDrain"
  | "userManager"
  | "bootId"
  | "scopes"
  | "clockStartMs"
  | "maxSeats"
  | "transcriptHomeDir"
  | "harnessProfiles"
>;

/** Uses the storage in a daemon's root through a connection of its own, beside the daemon's. */
export async function withStorage<T>(rootDir: string, use: (storage: Storage) => T): Promise<T> {
  await using stack = new AsyncDisposableStack();
  const storage = openStorage(
    {
      kind: "sqlite",
      databasePath: absolute(`${rootDir}/seatd.db`),
      logger: createMemoryLogger(),
      now: () => Date.now(),
    },
    stack,
  );
  return use(storage);
}

/** The seat every test here starts. */
export const SEAT = "lab-1";

/** The homes and daemons of one test file, each gone once its test ends. */
export interface MemoryHolderRig {
  /** A home that goes once the test ends. */
  freshHome(): Promise<DaemonHome>;
  /** A daemon over the home's database file whose seats run in the holder. It stops after the test unless the test stopped it. */
  bootOver(
    home: DaemonHome,
    holder: TerminalHolderMemory,
    options?: HolderBootOptions,
  ): Promise<BootedDaemon>;
}

export function memoryHolderRig(cleanups: Cleanups): MemoryHolderRig {
  return {
    freshHome: async (): Promise<DaemonHome> => {
      const home = await makeHome();
      cleanups.add(home.remove);
      return home;
    },
    bootOver: async (
      home: DaemonHome,
      holder: TerminalHolderMemory,
      options: HolderBootOptions = {},
    ): Promise<BootedDaemon> => {
      const daemon = await bootDaemon(home, { storage: "sqlite-file", holder: () => holder, ...options });
      cleanups.add(async () => {
        await daemon.stop();
      });
      return daemon;
    },
  };
}

/** A memory holder whose welcome names `build`, or none, as a holder older than build identities. */
export function memoryHolder(build?: BuildIdentity): TerminalHolderMemory {
  return createTerminalHolderMemory({
    firstPid: 960_000_000,
    holderPid: 4100,
    replayBytes: 1_048_576,
    now: () => Date.now(),
    build,
  });
}

/** Answers every spawn asked of the holder with `answer`, which is given the holder's own spawn and the request. */
export function interceptSpawns(
  holder: TerminalHolderMemory,
  answer: (spawn: HolderConnection["spawn"], request: TerminalSpawn) => ReturnType<HolderConnection["spawn"]>,
): void {
  const { connect } = holder;
  holder.connect = async (events: HolderEvents): ReturnType<TerminalHolderMemory["connect"]> => {
    const connected = await connect(events);
    if (!connected.ok) {
      return connected;
    }
    const { spawn } = connected.value;
    return {
      ...connected,
      value: {
        ...connected.value,
        spawn: (request: TerminalSpawn): ReturnType<HolderConnection["spawn"]> => answer(spawn, request),
      },
    };
  };
}

/** Holds accepted spawn requests while cancellation races the launch's asynchronous admission. */
export function pauseHolderSpawns(holder: TerminalHolderMemory): { isSpawning(): boolean; release(): void } {
  const gate = Promise.withResolvers<void>();
  let isSpawning = false;
  interceptSpawns(holder, async (spawn, request) => {
    isSpawning = true;
    await gate.promise;
    return spawn(request);
  });
  return { isSpawning: (): boolean => isSpawning, release: (): void => gate.resolve() };
}

/**
 * Every process the holder starts prints `chunk` before its spawn is answered, as a program that writes its first
 * line at once does on a loaded machine, where the holder's output frame reaches the daemon ahead of its answer.
 */
export function printBeforeAnswer(holder: TerminalHolderMemory, chunk: Uint8Array): void {
  interceptSpawns(holder, async (spawn, request) => {
    const started = await spawn(request);
    if (started.ok) {
      terminalOf(holder, started.value.pid).emit(chunk);
    }
    return started;
  });
}

export async function interruptedSeat(
  rig: MemoryHolderRig,
): Promise<{ home: DaemonHome; holder: TerminalHolderMemory }> {
  const home = await rig.freshHome();
  const holder = memoryHolder();
  const userManager = createUserManagerMemory();
  const daemon = await rig.bootOver(home, holder, { userManager });
  unwrap(await daemon.host.start({ seat: SEAT, provider: "/bin/sh", workDir: home.rootDir }));
  userManager.beginStop();
  await daemon.stop();
  holder.stop();
  holder.start();
  return { home, holder };
}

/** What the daemon says of `SEAT`. */
export async function seatInfo(daemon: BootedDaemon): Promise<SeatInfoResult> {
  return unwrap(await daemon.host.call("seatInfo", { args: { seat: SEAT }, read: readSeatInfoResult }));
}

/** Stops a daemon; a stop that was not graceful fails the test that set this up. */
export async function stopGracefully(daemon: BootedDaemon): Promise<void> {
  const code = await daemon.stop();
  if (code !== 0) {
    throw new Error(`the daemon's stop ended with ${code}, not gracefully`);
  }
}

export function stampOf(home: DaemonHome, id: EpisodeId): Promise<TerminalStamp | undefined> {
  return withStorage(home.rootDir, ({ episodes }) => episodes.get(id)?.terminal);
}

export function pendingRecovery(home: DaemonHome): Promise<readonly string[]> {
  return withStorage(home.rootDir, ({ recovery }) => recovery.list());
}

export function recoveryCancellation(home: DaemonHome, seat: string): Promise<number | undefined> {
  return withStorage(home.rootDir, ({ recovery }) => recovery.cancellationOf(unwrap(parseSeatName(seat))));
}

/** Fault injection: leave intent on disk as if a daemon died before acknowledging a successful launch. */
export function rememberRecovery(home: DaemonHome, seats: readonly string[]): Promise<void> {
  return withStorage(home.rootDir, ({ declarations, recovery }) => {
    const names = declarations.list().flatMap((row) => {
      if (row.ok && seats.includes(row.value.seat)) {
        return [row.value.seat];
      }
      return [];
    });
    recovery.enqueue(names);
  });
}

export function terminalOf(holder: TerminalHolderMemory, pid: number): MemoryTerminal {
  const terminal = holder.terminals.find((held) => held.pid === pid);
  if (terminal === undefined) {
    throw new Error(`the holder holds no terminal for pid ${pid}`);
  }
  return terminal;
}

/** The terminals open in the holder's current life. */
export function openTerminalsOf(holder: TerminalHolderMemory): readonly MemoryTerminal[] {
  return holder.terminals.filter((terminal) => terminal.isOpen);
}

/** The arguments a terminal's process was started with, after its executable. */
export function argsOf(terminal: MemoryTerminal): readonly string[] {
  return terminal.spawn.argv.slice(1);
}

/** Declares and starts a claude seat, and answers its process and the session its start pinned. */
export async function startPinnedClaude(
  daemon: BootedDaemon,
  options: { readonly holder: TerminalHolderMemory; readonly seat: string; readonly workDir: string },
): Promise<{ readonly pid: number; readonly pinned: string }> {
  const { holder, seat, workDir } = options;
  unwrap(await daemon.host.declare({ seat, provider: "claude", workDir }));
  const { pid } = unwrap(await daemon.host.start({ seat }));
  const args = argsOf(terminalOf(holder, pid));
  const at = args.indexOf("--session-id");
  const pinned = args[at + 1];
  if (at < 0 || pinned === undefined) {
    throw new Error(`the start pinned no session: ${args.join(" ")}`);
  }
  return { pid, pinned };
}

/** The seat's only open episode. */
export async function onlyOpenEpisode(home: DaemonHome): Promise<StoredEpisode> {
  const open = await withStorage(home.rootDir, ({ episodes }) => episodes.listOpenEpisodes());
  const [episode] = open;
  if (open.length !== 1 || episode === undefined) {
    throw new Error(`expected one open episode, found ${open.length}`);
  }
  return episode;
}

/** The screen's hash once its text shows `text`. */
export function hashShowing(daemon: BootedDaemon, text: string): Promise<string> {
  return awaitValue(
    daemon,
    async () => {
      const screen = unwrap(await daemon.host.readScreen(SEAT));
      if ("frame" in screen && screen.frame.includes(text)) {
        return screen.hash;
      }
    },
    { what: `${text} on the seat's screen` },
  );
}

/** Waits until the episode is stamped, and answers the stamp. */
export function awaitStamp(
  daemon: BootedDaemon,
  episode: { readonly home: DaemonHome; readonly id: EpisodeId },
): Promise<TerminalStamp> {
  return awaitValue(daemon, () => stampOf(episode.home, episode.id), {
    what: `the end of episode ${episode.id}`,
  });
}
