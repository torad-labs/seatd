import type { BuildIdentity } from "@seatd/protocol/build-identity";
import { openStorage } from "#composition/daemon-storage.ts";
import { createUserManagerMemory } from "#features/daemon/user-manager.memory.ts";
import type { EpisodeRepository, OpenEpisode, TerminalStamp } from "#features/seats/episode.repository.ts";
import {
  createTerminalHolderMemory,
  type MemoryTerminal,
  type TerminalHolderMemory,
} from "#features/seats/terminal-holder.memory.ts";
import type { HolderConnection, HolderEvents, TerminalSpawn } from "#features/seats/terminal-holder.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createMemoryLogger } from "#kernel/logger.memory.ts";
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
 * engine and the real database (20-terminal-holder.md section 6), and what a test reads of them.
 */

/** Reads the episodes in the home's database through its own connection, beside the daemon's. */
async function readEpisodes<T>(home: DaemonHome, read: (episodes: EpisodeRepository) => T): Promise<T> {
  const stack = new AsyncDisposableStack();
  try {
    const storage = openStorage(
      {
        kind: "sqlite",
        databasePath: absolute(`${home.rootDir}/seatd.db`),
        logger: createMemoryLogger(),
        now: () => Date.now(),
      },
      stack,
    );
    return read(storage.episodes);
  } finally {
    await stack.disposeAsync();
  }
}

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

/** The seat every test here starts. */
export const SEAT = "eli-1";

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

/** Holds accepted spawn requests while cancellation races the launch's asynchronous admission. */
export function pauseHolderSpawns(holder: TerminalHolderMemory): { isSpawning(): boolean; release(): void } {
  const gate = Promise.withResolvers<void>();
  let isSpawning = false;
  const { connect } = holder;
  holder.connect = async (events: HolderEvents): ReturnType<TerminalHolderMemory["connect"]> => {
    const connected = await connect(events);
    if (!connected.ok) {
      return connected;
    }
    const connection = connected.value;
    return {
      ...connected,
      value: {
        ...connection,
        spawn: async (spawn: TerminalSpawn): ReturnType<HolderConnection["spawn"]> => {
          isSpawning = true;
          await gate.promise;
          return connection.spawn(spawn);
        },
      },
    };
  };
  return { isSpawning: (): boolean => isSpawning, release: (): void => gate.resolve() };
}

/**
 * Every process the holder starts prints `chunk` before its spawn is answered, as a program that writes its first
 * line at once does on a loaded machine, where the holder's output frame reaches the daemon ahead of its answer.
 */
export function printBeforeAnswer(holder: TerminalHolderMemory, chunk: Uint8Array): void {
  const { connect } = holder;
  holder.connect = async (events: HolderEvents): ReturnType<TerminalHolderMemory["connect"]> => {
    const connected = await connect(events);
    if (!connected.ok) {
      return connected;
    }
    const connection = connected.value;
    return {
      ...connected,
      value: {
        ...connection,
        spawn: async (spawn: TerminalSpawn): ReturnType<HolderConnection["spawn"]> => {
          const started = await connection.spawn(spawn);
          if (started.ok) {
            terminalOf(holder, started.value.pid).emit(chunk);
          }
          return started;
        },
      },
    };
  };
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

export function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`${raw} is not absolute`);
  }
  return parsed.value;
}

export function stampOf(home: DaemonHome, id: EpisodeId): Promise<TerminalStamp | undefined> {
  return readEpisodes(home, (episodes) => episodes.get(id)?.terminal);
}

export async function pendingRecovery(home: DaemonHome): Promise<readonly string[]> {
  await using stack = new AsyncDisposableStack();
  return openStorage(
    {
      kind: "sqlite",
      databasePath: absolute(`${home.rootDir}/seatd.db`),
      logger: createMemoryLogger(),
      now: () => Date.now(),
    },
    stack,
  ).recovery.list();
}

export async function recoveryCancellation(home: DaemonHome, seat: string): Promise<number | undefined> {
  await using stack = new AsyncDisposableStack();
  return openStorage(
    {
      kind: "sqlite",
      databasePath: absolute(`${home.rootDir}/seatd.db`),
      logger: createMemoryLogger(),
      now: () => Date.now(),
    },
    stack,
  ).recovery.cancellationOf(unwrap(parseSeatName(seat)));
}

/** Fault injection: leave intent on disk as if a daemon died before acknowledging a successful launch. */
export async function rememberRecovery(home: DaemonHome, seats: readonly string[]): Promise<void> {
  await using stack = new AsyncDisposableStack();
  const storage = openStorage(
    {
      kind: "sqlite",
      databasePath: absolute(`${home.rootDir}/seatd.db`),
      logger: createMemoryLogger(),
      now: () => Date.now(),
    },
    stack,
  );
  const names = storage.declarations.list().flatMap((row) => {
    if (row.ok && seats.includes(row.value.seat)) {
      return [row.value.seat];
    }
    return [];
  });
  storage.recovery.enqueue(names);
}

export function terminalOf(holder: TerminalHolderMemory, pid: number): MemoryTerminal {
  const terminal = holder.terminals.find((held) => held.pid === pid);
  if (terminal === undefined) {
    throw new Error(`the holder holds no terminal for pid ${pid}`);
  }
  return terminal;
}

/** The seat's only open episode. */
export async function onlyOpenEpisode(home: DaemonHome): Promise<OpenEpisode> {
  const open = await readEpisodes(home, (episodes) => episodes.listOpen());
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
