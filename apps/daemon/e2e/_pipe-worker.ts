import type { MemoryLogger } from "@seatd/host/logger.memory";
import type { TerminalStamp } from "#features/seats/episode.repository.ts";
import { seatNamed } from "#kernel/_seat-names.ts";
import type { Cleanups } from "./_cleanups.ts";
import { childEnvironment, PIPE_ENTRY } from "./_cli.ts";
import type { DaemonHome } from "./_harness.ts";
import { withStorage } from "./_memory-holder-rig.ts";

/* Headless `seatd-pipe` workers, and what a daemon stored and logged of how each ended. */

/** The group every worker's seat is started in. */
const WORKER_GROUP = "workers";
const MISSING_EXIT_LINE = "with no exit reported";

interface WorkerOptions {
  readonly seat?: string;
  readonly env?: ReadonlyArray<readonly [string, string]>;
  /** What Bun runs as seatd-pipe, with its own arguments. Default: seatd-pipe itself. */
  readonly entry?: readonly string[];
}

type Worker = Bun.Subprocess<"pipe", "pipe", "pipe">;

/** A launcher of workers in a home's folder, as `defaultSeat` unless told otherwise, each ended after its test. */
function workerLauncher(
  cleanups: Cleanups,
  defaultSeat: string,
): (home: DaemonHome, command: readonly string[], options?: WorkerOptions) => Worker {
  return (home: DaemonHome, command: readonly string[], options: WorkerOptions = {}): Worker => {
    const { seat = defaultSeat, env = [], entry = [PIPE_ENTRY] } = options;
    const child = Bun.spawn(
      [process.execPath, ...entry, "--name", seat, "--group", WORKER_GROUP, "--", ...command],
      {
        cwd: home.dir,
        env: childEnvironment({ env }, home.rootDir),
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      },
    );
    cleanups.add(() => {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
    });
    return child;
  };
}

/** How the seat's latest episode ended, as the daemon on the root stored it. */
function latestStamp(rootDir: string, seat: string): Promise<TerminalStamp | undefined> {
  return withStorage(rootDir, ({ episodes }) => episodes.latestOf(seatNamed(seat))?.terminal);
}

/** The log's warnings of a seat that ended with no exit reported. */
function missingExitWarnings(logger: MemoryLogger): readonly string[] {
  return logger
    .lines()
    .map((line) => line.message)
    .filter((message) => message.includes(MISSING_EXIT_LINE));
}

export { latestStamp, missingExitWarnings, WORKER_GROUP, workerLauncher };
