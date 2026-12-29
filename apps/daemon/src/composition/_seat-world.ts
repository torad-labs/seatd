import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import { createMemoryLogger, type MemoryLogger } from "@seatd/host/logger.memory";
import { createManualClock, type ManualClock } from "@seatd/host/manual-clock.memory";
import type { ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import type { SeatExitNotice } from "#features/events/event.types.ts";
import type { MemoryObserver } from "#features/events/seat-observer.memory.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { EpisodeExtensions } from "#features/seats/episode-extensions.port.ts";
import { createPidControlMemory, type PidControlMemory } from "#features/seats/pid-control.memory.ts";
import type { SeatNameFold, SeatServiceDeps } from "#features/seats/seat.service.ts";
import type { SeatExit, SpawnRequest } from "#features/seats/seat.types.ts";
import type { SeatHolding } from "#features/seats/seat-holding.port.ts";
import { createSeatLauncherMemory, type SeatLauncherMemory } from "#features/seats/seat-launcher.memory.ts";
import type { SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import { createSeatNameRepositoryMemory } from "#features/seats/seat-name.repository.memory.ts";
import type { SeatNameRepository } from "#features/seats/seat-name.repository.ts";
import type { SeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import { createSeatStorageMemory } from "#features/seats/seat-storage.memory.ts";
import type { SeatStorage } from "#features/seats/seat-storage.port.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import type {
  JournalEntry,
  JournalRepository,
  JournalSeq,
  StoredJournalEntry,
} from "#kernel/journal.repository.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { type Principal, parseRoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createFaultyEngines, type FaultyEngines } from "./_seat-world-engines.ts";
import {
  createCountingIds,
  createWorldProbes,
  type SeatServices,
  seatLimitsOf,
  WORLD_START_MS,
  type WorldProbes,
  wireSeatServices,
} from "./_seat-world-parts.ts";
import { servedScopes, type WorldScopeOptions, worldScopes } from "./_seat-world-scopes.ts";
import { launchingOn } from "./seat-launcher-lives.memory.ts";

/*
 * The seats feature as the daemon root composes it (`daemon-root.ts`), for the seat service's tests:
 * real access, events, screen and seat services wired over fake edges (PTY, scopes, screen library, disk, clock, log).
 */

/** A configured role's principal, by the name `SEATD_ROLES` would give it. */
function roleOf(raw: string): Principal {
  const parsed = parseRoleName(raw);
  if (!parsed.ok) {
    throw new Error(`test role name ${raw} is not valid`);
  }
  return { kind: "role", role: parsed.value };
}

/** The first pid the launcher gives a process. */
const FIRST_SEAT_PID = 4000;

/** How many promise turns `until` lets pass before it gives up. */
const MAX_TURNS = 100;

/** The position before the journal's first line. */
const BEFORE_THE_FIRST_LINE = 0;

function isJournalSeq(value: number): value is JournalSeq {
  return Number.isInteger(value) && value >= 0;
}

/** The journal on disk, read from its start. */
function allLines(inner: JournalRepository): readonly StoredJournalEntry[] {
  if (!isJournalSeq(BEFORE_THE_FIRST_LINE)) {
    throw new Error("the start of the journal is not a journal position");
  }
  return inner.since(BEFORE_THE_FIRST_LINE, Number.MAX_SAFE_INTEGER);
}

function createRefusingJournal(inner: JournalRepository): RefusingJournal {
  const journal: RefusingJournal = {
    isRefusingAppends: false,
    append: (entry: JournalEntry): JournalSeq => {
      if (journal.isRefusingAppends) {
        throw new Error("memory: the journal refuses appends");
      }
      return inner.append(entry);
    },
    since: (seq: JournalSeq, limit: number): readonly StoredJournalEntry[] => inner.since(seq, limit),
    prune: inner.prune,
    lines: (): readonly StoredJournalEntry[] => allLines(inner),
  };
  return journal;
}

/** The launcher the seat service is handed: one whose processes run on `lives`, where the world has them. */
function launcherOn(launcher: SeatLauncher, lives: ProcessSignalsMemory | undefined): SeatLauncher {
  if (lives === undefined) {
    return launcher;
  }
  return launchingOn(launcher, lives);
}

/** The memory repositories, under a transaction that undoes both. */
function memoryStores(clock: ManualClock): SeatWorldStores {
  const episodes = createEpisodeRepositoryMemory();
  const journal = createJournalRepositoryMemory({ now: () => clock.now() });
  return {
    episodes,
    journal,
    storage: createSeatStorageMemory({ covers: [episodes, journal] }),
  };
}

/** The stores the seat service writes, and the transaction they share. */
export interface SeatWorldStores {
  readonly episodes: EpisodeRepository;
  readonly journal: JournalRepository;
  readonly storage: SeatStorage;
}

export interface SeatWorldOptions extends WorldScopeOptions {
  readonly holding?: SeatHolding;
  readonly maxSeats?: number;
  readonly nameMaxBytes?: number;
  readonly survivorScan?: Promise<void>;
  stores?(clock: ManualClock): SeatWorldStores;
  readonly episodeExtensions?: EpisodeExtensions;
  readonly seatNames?: SeatNameRepository;
  readonly pipeModelSwitchesOf?: SeatServiceDeps["pipeModelSwitchesOf"];
  readonly pipeModelSwitchOf?: SeatServiceDeps["pipeModelSwitchOf"];
  /** What the store of automatic restorations answers a launch that is one; absent, there is no such store. */
  readonly recovery?: Pick<SeatServiceDeps, "isRecoveryPending" | "recordRecoveryScope">;
  /** What the root does with a fold, run after the world records it; absent, the fold is only recorded. */
  onNameFolded?(fold: SeatNameFold): void;
  /**
   * The host's processes, on which each process the launcher starts runs as a life of its pid. Absent, the seat
   * service knows each seat's leader by its pid alone.
   */
  readonly lives?: ProcessSignalsMemory;
  /** The host's processes by pid, which outlive a daemon: the world before's. Absent, this world's own. */
  readonly pids?: PidControlMemory;
  /** The daemon's own pid, for a world where a seat's leader is the daemon itself. */
  readonly daemonPid?: number;
  /** Where the host places processes, read in place of the scopes' own table, as over a written /proc. */
  readonly membership?: ContainmentMembership;
}

/** The journal on disk, with a switch that refuses appends as a disk that went away does. */
export interface RefusingJournal extends JournalRepository {
  /** While set, every append throws and stores nothing. */
  isRefusingAppends: boolean;
  /** Every line on disk, oldest first. */
  lines(): readonly StoredJournalEntry[];
}

export type { FaultyEngines } from "./_seat-world-engines.ts";

export interface SeatWorld extends SeatServices, WorldProbes {
  readonly clock: ManualClock;
  /** The seat ceiling the world was asked for; undefined for its default. */
  readonly maxSeats: number | undefined;
  /** The renames of running seats the seat service stores, and those it folded once their processes ended. */
  readonly seatNames: SeatNameRepository;
  readonly folds: readonly SeatNameFold[];
  readonly logger: MemoryLogger;
  readonly launcher: SeatLauncherMemory;
  readonly scopes: SeatScopesMemory;
  readonly lives: ProcessSignalsMemory | undefined;
  readonly pids: PidControlMemory;
  readonly engines: FaultyEngines;
  readonly episodes: EpisodeRepository;
  readonly journal: RefusingJournal;
  readonly stores: SeatWorldStores;
}

export function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

/** A spawn of the allowlisted `claude` by the gym, with whatever the test sets on top. */
export function spawnRequest(raw: string, extra: Partial<SpawnRequest> = {}): SpawnRequest {
  const request: SpawnRequest = {
    seat: seatNamed(raw),
    provider: "claude",
    workDir: undefined,
    episodeLabel: undefined,
    extraArgs: [],
    env: {},
    model: undefined,
    labels: NO_LABELS,
    requester: roleOf("gym"),
    ...extra,
  };
  if (extra.labels !== undefined || request.episodeLabel === undefined) {
    return request;
  }
  return { ...request, labels: { episodeLabel: request.episodeLabel } };
}

/** The exits an observer heard, oldest first. */
export function exitsHeard(observer: MemoryObserver): readonly SeatExit[] {
  return exitReportsHeard(observer).map(({ code, signal }) => ({ code, signal }));
}

/** The exits an observer heard with their detail, how each episode ended, its pid and labels. */
export function exitReportsHeard(observer: MemoryObserver): readonly SeatExitNotice[] {
  return observer.accepted.flatMap((event) => {
    if (event.kind === "exit") {
      return [event.exit];
    }
    return [];
  });
}

/** The output an observer heard, as text. */
export function outputHeard(observer: MemoryObserver): string {
  const decoder = new TextDecoder();
  return observer.accepted
    .flatMap((event) => {
      if (event.kind === "output") {
        return [decoder.decode(event.bytes)];
      }
      return [];
    })
    .join("");
}

/** Lets promise callbacks run, without sleeping, until the predicate holds. */
export async function until(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < MAX_TURNS && !predicate(); turn += 1) {
    await Promise.resolve();
  }
  if (!predicate()) {
    throw new Error("condition never held");
  }
}

export function createSeatWorld(options: SeatWorldOptions = {}): SeatWorld {
  const clock = createManualClock(WORLD_START_MS);
  const logger = createMemoryLogger();
  const stores = (options.stores ?? memoryStores)(clock);
  const journal = createRefusingJournal(stores.journal);
  const launcher = createSeatLauncherMemory({ firstPid: FIRST_SEAT_PID });
  const { lives, pids = createPidControlMemory(options.lives) } = options;
  const scopes = worldScopes(options, (pid: number): void => pids.end(pid));
  const engines = createFaultyEngines();
  const seatNames = options.seatNames ?? createSeatNameRepositoryMemory();
  const folds: SeatNameFold[] = [];
  const services = wireSeatServices({
    clock,
    logger,
    ids: createCountingIds(),
    journal,
    episodes: stores.episodes,
    storage: stores.storage,
    launcher: launcherOn(launcher, lives),
    holding: options.holding,
    scopes: servedScopes(scopes, { heldScan: options.survivorScan, membership: options.membership }),
    engines,
    limits: { ...seatLimitsOf(options.maxSeats), nameMaxBytes: options.nameMaxBytes },
    extensions: options.episodeExtensions,
    names: {
      seatNames,
      onNameFolded: (fold: SeatNameFold): void => {
        folds.push(fold);
        options.onNameFolded?.(fold);
      },
      pids,
      lives,
      daemonPid: options.daemonPid,
      pipeModelSwitchesOf: options.pipeModelSwitchesOf,
      pipeModelSwitchOf: options.pipeModelSwitchOf,
      ...options.recovery,
    },
  });
  return {
    ...services,
    clock,
    maxSeats: options.maxSeats,
    lives,
    seatNames,
    folds,
    logger,
    launcher,
    scopes,
    pids,
    engines,
    episodes: stores.episodes,
    journal,
    stores,
    ...createWorldProbes({ ...services, launcher, episodes: stores.episodes, journal }),
  };
}
