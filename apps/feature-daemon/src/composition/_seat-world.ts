import type { SeatExitNotice } from "#features/events/event.types.ts";
import type { MemoryObserver } from "#features/events/seat-observer.memory.ts";
import type { FeedOutcome } from "#features/screen/screen.types.ts";
import { createMemoryScreenEngineFactory } from "#features/screen/screen-engine-factory.memory.ts";
import type { ScreenEngine, ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { EpisodeExtensions } from "#features/seats/episode-extensions.port.ts";
import { createPidControlMemory, type PidControlMemory } from "#features/seats/pid-control.memory.ts";
import type { SeatNameFold, SeatServiceDeps } from "#features/seats/seat.service.ts";
import type { SeatExit, SpawnRequest } from "#features/seats/seat.types.ts";
import type { SeatHolding } from "#features/seats/seat-holding.port.ts";
import { createSeatLauncherMemory, type SeatLauncherMemory } from "#features/seats/seat-launcher.memory.ts";
import { createSeatNameRepositoryMemory } from "#features/seats/seat-name.repository.memory.ts";
import type { SeatNameRepository } from "#features/seats/seat-name.repository.ts";
import type { SeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import { createSeatStorageMemory } from "#features/seats/seat-storage.memory.ts";
import type { SeatStorage } from "#features/seats/seat-storage.port.ts";
import type { GridSize } from "#kernel/grid-size.ts";
import { createJournalRepositoryMemory } from "#kernel/journal.repository.memory.ts";
import type {
  JournalEntry,
  JournalRepository,
  JournalSeq,
  StoredJournalEntry,
} from "#kernel/journal.repository.ts";
import { NO_LABELS } from "#kernel/label-map.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { type Principal, parseRoleName } from "#kernel/principal.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import {
  createCountingIds,
  createWorldProbes,
  type SeatServices,
  seatLimitsOf,
  WORLD_START_MS,
  type WorldProbes,
  wireSeatServices,
  withHeldSurvivorScan,
} from "./_seat-world-parts.ts";
import { type WorldScopeOptions, worldScopes } from "./_seat-world-scopes.ts";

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
    lines: (): readonly StoredJournalEntry[] => allLines(inner),
  };
  return journal;
}

/** The engine, whose feed throws once the parser is said to reject chunks. */
function rejectingFeedOf(engine: ScreenEngine, isBroken: () => boolean): ScreenEngine {
  return {
    ...engine,
    feed: (bytes: Uint8Array): FeedOutcome => {
      if (isBroken()) {
        throw new Error("parser rejected the chunk");
      }
      return engine.feed(bytes);
    },
    [Symbol.dispose]: (): void => engine[Symbol.dispose](),
  };
}

function createFaultyEngines(): FaultyEngines {
  const inner = createMemoryScreenEngineFactory();
  let createFailure: string | undefined;
  let isFeedBroken = false;
  return {
    create: (size: GridSize): ScreenEngine => {
      if (createFailure !== undefined) {
        const message = createFailure;
        createFailure = undefined;
        throw new Error(message);
      }
      return rejectingFeedOf(inner.create(size), () => isFeedBroken);
    },
    failNextCreate: (message: string): void => {
      createFailure = message;
    },
    breakFeeds: (): void => {
      isFeedBroken = true;
    },
  };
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
  readonly pipeModelSwitchOf?: SeatServiceDeps["pipeModelSwitchOf"];
}

/** The journal on disk, with a switch that refuses appends as a disk that went away does. */
export interface RefusingJournal extends JournalRepository {
  /** While set, every append throws and stores nothing. */
  isRefusingAppends: boolean;
  /** Every line on disk, oldest first. */
  lines(): readonly StoredJournalEntry[];
}

/** The native screen library, as the memory engine stands for it, with the faults the FFI can give. */
export interface FaultyEngines extends ScreenEngineFactory {
  /** The next screen the library is asked to create throws, as an FFI that returned a null handle. */
  failNextCreate(message: string): void;
  /** From now on every feed throws, as a parser that rejected the chunk. */
  breakFeeds(): void;
}

export interface SeatWorld extends SeatServices, WorldProbes {
  readonly clock: ManualClock;
  /** The renames of running seats the seat service stores, and those it folded once their processes ended. */
  readonly seatNames: SeatNameRepository;
  readonly folds: readonly SeatNameFold[];
  readonly logger: MemoryLogger;
  readonly launcher: SeatLauncherMemory;
  readonly scopes: SeatScopesMemory;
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
  const exits: SeatExitNotice[] = [];
  for (const event of observer.accepted) {
    if (event.kind === "exit") {
      exits.push(event.exit);
    }
  }
  return exits;
}

/** The output an observer heard, as text. */
export function outputHeard(observer: MemoryObserver): string {
  const decoder = new TextDecoder();
  let heard = "";
  for (const event of observer.accepted) {
    if (event.kind === "output") {
      heard += decoder.decode(event.bytes);
    }
  }
  return heard;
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
  const scopes = worldScopes(options);
  const pids = createPidControlMemory();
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
    launcher,
    holding: options.holding,
    scopes: withHeldSurvivorScan(scopes, options.survivorScan),
    engines,
    limits: { ...seatLimitsOf(options.maxSeats), nameMaxBytes: options.nameMaxBytes },
    extensions: options.episodeExtensions,
    names: {
      seatNames,
      onNameFolded: folds.push.bind(folds),
      pids,
      pipeModelSwitchOf: options.pipeModelSwitchOf,
    },
  });
  return {
    ...services,
    clock,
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
