import { parseConfiguredProfiles } from "#features/harnesses/configured-profile.policy.ts";
import type { LaunchedCommand } from "#features/harnesses/harness.types.ts";
import { buildHarnessCatalog, type HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { EpisodeRepository, NewEpisode, TerminalStamp } from "#features/seats/episode.repository.ts";
import {
  createSeatLauncherMemory,
  type MemoryProcess,
  type SeatLauncherMemory,
} from "#features/seats/seat-launcher.memory.ts";
import type { ProcessSpec } from "#features/seats/seat-launcher.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { CANONICAL_GRID_SIZE } from "#kernel/grid-size.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createSeatProcessLog, type SeatProcessLog } from "./seat-process-log.ts";

/*
 * The seat process log's test rig: a log over a memory launcher and the episode store, with a wall
 * clock the test sets, and the launches, places and moments the tests share.
 */

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`test seat name refused: ${raw}`);
  }
  return parsed.value;
}

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path refused: ${raw}`);
  }
  return parsed.value;
}

const BUILT_IN_HARNESSES: HarnessCatalog = harnessesOf([]);

/** A process the log launched, and the episode opened for it. */
interface StartedProcess {
  readonly id: EpisodeId;
  readonly process: MemoryProcess;
}

/** The seat a test process runs for; only the terminal holder reads it. */
function testOwner(): ProcessSpec["owner"] {
  const seat = parseSeatName("launcher-test");
  if (!seat.ok) {
    throw new Error("the test seat name is not a seat name");
  }
  return { seat: seat.value, token: "test-token", isShell: false };
}

/** How far a process start reaches, as the root gives the log. */
export const REACH_MS = 65_000;
export const FIRST_PID = 41;

/** The wall time the first process starts at, and the clock reads when a test begins. */
export const FIRST_START_MS = 1_000_000;
/** The second process, one second after the first. */
export const SECOND_START_MS = 1_001_000;
/** When the first process's exit is seen, thirty seconds after it started. */
export const EXIT_SEEN_MS = 1_030_000;
/** A second process starts at this time, thirty seconds after the first and so within reach of it. */
export const START_WITHIN_REACH_MS = 1_030_000;
/** A process's episode ends with its connection two seconds after the process started. */
export const OWNERSHIP_LOST_MS = 1_002_000;
/** An episode's two natural endings, and the earlier run's episode ending after the daemon came up again. */
export const EPISODE_ENDED_MS = 1_010_000;
export const EPISODE_ENDED_AGAIN_MS = 1_020_000;
export const EARLIER_EPISODE_ENDED_MS = 1_002_000;
/** Far past the reach of any start in these tests. */
export const LONG_AFTER_MS = 90_000_000;
/** Past the reach of the first start, while a process started within reach of it still runs. */
export const WELL_PAST_REACH_MS = 5_000_000;
/** How far past the reach of the first start the next process starts, so no running process is within reach of it. */
export const PAST_REACH_BY_MS = 10_000;

export const alpha: SeatName = seatNamed("alpha");
export const beta: SeatName = seatNamed("beta");

/** A codex session id, as its rollouts' file names spell one. */
export const RESUMED = "019a2b3c-0000-7000-8000-00000000000b";

export const CODEX_IN_SHARED: LaunchedCommand = {
  executable: "/usr/local/bin/codex",
  workDir: "/home/m",
  args: ["-C", "shared-checkout", "--model", "gpt-5"],
};
export const SHELL_ELSEWHERE: LaunchedCommand = {
  executable: "/bin/bash",
  workDir: "/home/m/other-checkout",
  args: [],
};
/** Where each is read to work: codex in the checkout its `-C` names, and the shell, a profile of no executable name, as nothing. */
export const CODEX_IN_SHARED_PLACE = { provider: "codex", workDir: "/home/m/shared-checkout" };
export const SHELL_ELSEWHERE_PLACE = { provider: undefined, workDir: "/home/m/other-checkout" };

/** The built-in profiles and the configured ones these entries describe, as SEATD_HARNESS_PROFILES gives them. */
export function harnessesOf(entries: readonly object[]): HarnessCatalog {
  const configured = parseConfiguredProfiles(JSON.stringify(entries));
  if (!configured.ok) {
    throw new Error(configured.error);
  }
  const catalog = buildHarnessCatalog(configured.value);
  if (!catalog.ok) {
    throw new Error(catalog.error);
  }
  return catalog.value;
}

export function specOf(launch: LaunchedCommand): ProcessSpec {
  return {
    executable: absolute(launch.executable),
    args: launch.args,
    cwd: absolute(launch.workDir),
    env: {},
    size: CANONICAL_GRID_SIZE,
    scope: undefined,
    owner: testOwner(),
  };
}

export function started(
  seat: SeatName,
  process: { readonly pid: number; readonly startedAt: number },
): NewEpisode {
  const { pid, startedAt } = process;
  return {
    seat,
    label: undefined,
    provider: "/usr/local/bin/codex",
    pid,
    scope: undefined,
    startedAt,
    labels: {},
  };
}

export function ended(at: number): TerminalStamp {
  return { reason: "natural", at, exit: { code: 0, signal: undefined }, cause: undefined };
}

/** The stamp a closed spawning connection leaves: the episode ends, and its process is not stopped. */
export function ownershipLost(at: number): TerminalStamp {
  return { reason: "faultTruncated", at, exit: undefined, cause: undefined };
}

export interface Rig {
  readonly log: SeatProcessLog;
  readonly stored: EpisodeRepository;
  readonly launcher: SeatLauncherMemory;
  /** Launches the seat's process through the log and opens its episode right after, as the seat service does. */
  start(
    seat: SeatName,
    options: { readonly launch: LaunchedCommand; readonly startedAt: number },
  ): Promise<StartedProcess>;
  /** The process exits, and the exit has been seen by everyone listening for it. */
  exit(memoryProcess: MemoryProcess): Promise<void>;
  /** Sets the wall clock the log reads. */
  at(ms: number): void;
}

export function rig(
  stored: EpisodeRepository = createEpisodeRepositoryMemory(),
  harnesses: HarnessCatalog = BUILT_IN_HARNESSES,
): Rig {
  let wallMs = FIRST_START_MS;
  const launcher = createSeatLauncherMemory({ firstPid: FIRST_PID });
  const log = createSeatProcessLog({
    episodes: stored,
    launcher,
    harnesses,
    reachMs: REACH_MS,
    now: () => wallMs,
  });

  async function start(
    seat: SeatName,
    options: { readonly launch: LaunchedCommand; readonly startedAt: number },
  ): Promise<StartedProcess> {
    const launched = await log.launcher.spawn(specOf(options.launch));
    const memoryProcess = launcher.processes.at(-1);
    if (!launched.ok || memoryProcess === undefined) {
      throw new Error("the memory launcher refused a test spawn");
    }
    const id = log.episodes.open(started(seat, { pid: launched.value.pid, startedAt: options.startedAt }));
    return { id, process: memoryProcess };
  }

  async function exit(memoryProcess: MemoryProcess): Promise<void> {
    memoryProcess.exit({ code: 0, signal: undefined });
    await memoryProcess.exited;
  }

  return {
    log,
    stored,
    launcher,
    start,
    exit,
    at: (ms: number): void => {
      wallMs = ms;
    },
  };
}
