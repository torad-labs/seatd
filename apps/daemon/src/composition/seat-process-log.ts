import type { KnownSeatProcess, ProcessPlace } from "#adapters/transcripts/transcript.adapter.ts";
import type { LaunchedCommand } from "#features/harnesses/harness.types.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import type {
  EpisodeRepository,
  NewEpisode,
  OpenEpisode,
  StoredEpisode,
  TerminalStamp,
} from "#features/seats/episode.repository.ts";
import type { AdoptedSeat } from "#features/seats/seat.service.ts";
import type { EpisodeEnd } from "#features/seats/seat.types.ts";
import type {
  ProcessSpawnFailure,
  ProcessSpec,
  SeatLauncher,
  SeatProcess,
} from "#features/seats/seat-launcher.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";

interface LaunchedProcess {
  readonly env: Readonly<Record<string, string>>;
  readonly place: ProcessPlace;
  /** The session its launch's arguments run it in; undefined when they name none it is sure to run. */
  readonly sessionId: string | undefined;
  isRunning: boolean;
  /** Undefined until its exit is seen. */
  exitedAtMs: number | undefined;
}

interface LoggedProcess {
  readonly seat: SeatName;
  readonly pid: number;
  readonly startedAtMs: number;
  /** Undefined for a process this log did not see launched, such as one an earlier run started. */
  readonly launched: LaunchedProcess | undefined;
}

interface SeatProcessLogDeps {
  readonly episodes: EpisodeRepository;
  readonly launcher: SeatLauncher;
  /** The profiles a launch is read with. */
  readonly harnesses: HarnessCatalog;
  readonly reachMs: number;
  readonly logger?: Logger | undefined;
  now(): number;
}

interface LogTables {
  readonly logged: Map<EpisodeId, LoggedProcess>;
  /** Each launched process by pid until its episode opens. One whose episode never opens leaves at its exit. */
  readonly unopened: Map<number, LaunchedProcess>;
}

/**
 * Where a launched process works, and the session it runs, read with the profile its executable belongs
 * to (docs/harness-profiles.md section 4): its provider, the directory the profile reads from the launch,
 * and the session its arguments run it in, which a resume names (section 4.1). A login shell keeps no
 * transcript, so it is read by its file name like any executable, which names no profile unless one is
 * named for it.
 */
function readLaunch(
  launch: LaunchedCommand,
  harnesses: HarnessCatalog,
): { readonly place: ProcessPlace; readonly sessionId: string | undefined } {
  const profile = harnesses.profileOfLaunch({ executable: launch.executable, isShell: false });
  if (profile === undefined) {
    return { place: { provider: undefined, workDir: launch.workDir }, sessionId: undefined };
  }
  return {
    place: { provider: profile.provider, workDir: profile.workDirOf(launch) },
    sessionId: profile.sessions.sessionOfLaunch(launch.args),
  };
}

function loadOpenEpisodes(stored: EpisodeRepository): Map<EpisodeId, LoggedProcess> {
  const logged = new Map<EpisodeId, LoggedProcess>();
  for (const open of stored.listOpen()) {
    const episode = stored.get(open.id);
    if (episode !== undefined) {
      logged.set(open.id, {
        seat: open.seat,
        pid: episode.pid,
        startedAtMs: open.startedAt,
        launched: undefined,
      });
    }
  }
  return logged;
}

function isRunning(entry: LoggedProcess): boolean {
  return entry.launched?.isRunning ?? false;
}

function prune(
  logged: Map<EpisodeId, LoggedProcess>,
  options: { readonly at: number; readonly reachMs: number },
): void {
  const { at, reachMs } = options;
  const running = [...logged.values()].filter(isRunning);
  for (const [id, entry] of logged) {
    const isFindable =
      isRunning(entry) ||
      at - entry.startedAtMs <= reachMs ||
      running.some((other) => Math.abs(other.startedAtMs - entry.startedAtMs) <= reachMs);
    if (!isFindable) {
      logged.delete(id);
    }
  }
}

interface WatchDeps {
  readonly unopened: Map<number, LaunchedProcess>;
  readonly logger?: Logger | undefined;
  now(): number;
}

function watchExit(seatProcess: SeatProcess, launched: LaunchedProcess, deps: WatchDeps): void {
  const markExited = (): void => {
    launched.isRunning = false;
    launched.exitedAtMs = deps.now();
    if (deps.unopened.get(seatProcess.pid) === launched) {
      deps.unopened.delete(seatProcess.pid);
    }
  };
  void seatProcess.exited.then(markExited, (error: unknown) => {
    deps.logger?.warn("seat process exit watch rejected; marking process exited", {
      pid: seatProcess.pid,
      error,
    });
    markExited();
  });
}

function createLoggingLauncher(
  deps: WatchDeps & { readonly launching: SeatLauncher; readonly harnesses: HarnessCatalog },
): SeatLauncher {
  const { launching, harnesses, unopened } = deps;
  return {
    spawn: async (spec: ProcessSpec): Promise<Result<SeatProcess, ProcessSpawnFailure>> => {
      const result = await launching.spawn(spec);
      if (!result.ok || spec.owner.isolation !== undefined) {
        return result;
      }
      const launched: LaunchedProcess = {
        ...readLaunch({ executable: spec.executable, workDir: spec.cwd, args: spec.args }, harnesses),
        env: spec.env,
        isRunning: true,
        exitedAtMs: undefined,
      };
      unopened.set(result.value.pid, launched);
      watchExit(result.value, launched, deps);
      return result;
    },
  };
}

/** Records an adopted process as a live launch from its holder tag. */
function adoptProcess(
  adopted: AdoptedSeat,
  deps: { readonly tables: LogTables; readonly harnesses: HarnessCatalog; readonly watch: WatchDeps },
): void {
  if (adopted.tag.isolation !== undefined) {
    return;
  }
  const entry = deps.tables.logged.get(adopted.episode);
  if (entry === undefined) {
    return;
  }
  const { executable, cwd, args } = adopted.tag;
  const launched: LaunchedProcess = {
    ...readLaunch({ executable, workDir: cwd, args }, deps.harnesses),
    env: adopted.tag.env ?? {},
    isRunning: true,
    exitedAtMs: undefined,
  };
  deps.tables.logged.set(adopted.episode, { ...entry, launched });
  watchExit(adopted.process, launched, deps.watch);
}

function createLoggingEpisodes(deps: {
  readonly stored: EpisodeRepository;
  readonly tables: LogTables;
  prune(): void;
}): EpisodeRepository {
  const { stored, tables } = deps;
  return {
    open: (episode: NewEpisode): EpisodeId => {
      const id = stored.open(episode);
      deps.prune();
      const launched = tables.unopened.get(episode.pid);
      tables.unopened.delete(episode.pid);
      tables.logged.set(id, {
        seat: episode.seat,
        pid: episode.pid,
        startedAtMs: episode.startedAt,
        launched,
      });
      return id;
    },
    stampTerminal: (id: EpisodeId, stamp: TerminalStamp): boolean => stored.stampTerminal(id, stamp),
    listOpen: (): readonly OpenEpisode[] => stored.listOpen(),
    listOpenEpisodes: (): readonly StoredEpisode[] => stored.listOpenEpisodes(),
    openOf: (seat: SeatName): readonly StoredEpisode[] => stored.openOf(seat),
    hasLabel: (label: string): boolean => stored.hasLabel(label),
    get: (id: EpisodeId): StoredEpisode | undefined => stored.get(id),
    latestOf: (seat: SeatName): ReturnType<EpisodeRepository["latestOf"]> => stored.latestOf(seat),
    latestAdoptionOf: (origin: EpisodeId): StoredEpisode | undefined => stored.latestAdoptionOf(origin),
    latestLabeled: (label: string): StoredEpisode | undefined => stored.latestLabeled(label),
    latestEndOf: (seat: SeatName): EpisodeEnd | undefined => stored.latestEndOf(seat),
    processStartOf: (seat: SeatName, process: Pick<NewEpisode, "pid" | "scope">): number | undefined =>
      stored.processStartOf(seat, process),
    listShutDownSince: (at: number): readonly SeatName[] => stored.listShutDownSince(at),
    listEndedSince: (at: number): readonly SeatName[] => stored.listEndedSince(at),
    listRebootableSince: (at: number): readonly SeatName[] => stored.listRebootableSince(at),
    renameSeat: (id: EpisodeId, seat: SeatName): void => {
      stored.renameSeat(id, seat);
    },
    replaceProcess: (id: EpisodeId, process: Parameters<EpisodeRepository["replaceProcess"]>[1]): void => {
      stored.replaceProcess(id, process);
      // The log's own row dates the process's lookups, so it moves with the store's.
      const entry = tables.logged.get(id);
      if (entry !== undefined) {
        tables.logged.set(id, { ...entry, pid: process.pid });
      }
    },
  };
}

/** The field a listing carries only once the process's exit was seen. */
function exitedAtOf(entry: LoggedProcess): { readonly exitedAtMs?: number } {
  const exitedAtMs = entry.launched?.exitedAtMs;
  if (exitedAtMs === undefined) {
    return {};
  }
  return { exitedAtMs };
}

/** The field a listing carries only when the launch named a session it is sure to run. */
function launchedSessionOf(entry: LoggedProcess): { readonly launchedSessionId?: string } {
  const launchedSessionId = entry.launched?.sessionId;
  if (launchedSessionId === undefined) {
    return {};
  }
  return { launchedSessionId };
}

function describeProcess(entry: LoggedProcess): KnownSeatProcess {
  return {
    seat: entry.seat,
    process: { pid: entry.pid, startedAtMs: entry.startedAtMs },
    place: entry.launched?.place,
    isRunning: isRunning(entry),
    ...exitedAtOf(entry),
    ...launchedSessionOf(entry),
  };
}

export interface SeatProcessLog {
  environmentOf(seat: SeatName): Readonly<Record<string, string>> | undefined;
  /** The repository the seat service writes through: each call reaches the stored one, and is logged. */
  readonly episodes: EpisodeRepository;
  readonly launcher: SeatLauncher;
  /** Each process still running, and each exited one a process start could still find the rollout of. */
  list(): readonly KnownSeatProcess[];
  adopted(seats: readonly AdoptedSeat[]): void;
}

/**
 * The seat processes a rollout found from a process start could belong to (docs/cli-reference.md §8).
 * The seat service launches every process through the log's launcher and opens its episode, with its
 * pid and start, right after, so the log learns from the launch where the process works, and from the
 * process's own exit when it stops running. An episode can end while its process runs on,
 * as when the connection that spawned it closes, so its stamp says nothing here. It begins with the
 * episodes the store still holds open from an earlier run: those processes are not this run's to watch,
 * so each is known only by its start, as exited, and as launched as nobody can say.
 *
 * A rollout is found within reach of a process's start, so an exited process can contend only with one
 * started within reach of it. It is kept while a process could still start within reach, or while one
 * still running started within reach of it, and dropped after.
 */
export function createSeatProcessLog(deps: SeatProcessLogDeps): SeatProcessLog {
  const { reachMs } = deps;
  const tables: LogTables = { logged: loadOpenEpisodes(deps.episodes), unopened: new Map() };
  const watch: WatchDeps = { unopened: tables.unopened, logger: deps.logger, now: () => deps.now() };
  const pruneLogged = (): void => prune(tables.logged, { at: deps.now(), reachMs });
  return {
    episodes: createLoggingEpisodes({ stored: deps.episodes, tables, prune: pruneLogged }),
    launcher: createLoggingLauncher({ launching: deps.launcher, harnesses: deps.harnesses, ...watch }),
    list: (): readonly KnownSeatProcess[] => {
      pruneLogged();
      return [...tables.logged.values()].map(describeProcess);
    },
    environmentOf: (seat: SeatName): Readonly<Record<string, string>> | undefined => {
      let latest: LoggedProcess | undefined;
      for (const entry of tables.logged.values()) {
        if (entry.seat === seat && isRunning(entry)) {
          latest = entry;
        }
      }
      return latest?.launched?.env;
    },
    adopted: (seats: readonly AdoptedSeat[]): void => {
      for (const seat of seats) {
        adoptProcess(seat, { tables, harnesses: deps.harnesses, watch });
      }
    },
  };
}
