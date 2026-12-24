import type { ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import {
  type ClientTokenRepositoryMemory,
  createClientTokenRepositoryMemory,
} from "#features/access/client-token.repository.memory.ts";
import { createTokenRepositoryMemory } from "#features/access/token.repository.memory.ts";
import type { TokenRepository } from "#features/access/token.repository.ts";
import {
  createDeclarationRepositoryMemory,
  type DeclarationRepositoryMemory,
} from "#features/declarations/declaration.repository.memory.ts";
import {
  createRunningSessionMemory,
  type RunningSessionMemory,
} from "#features/declarations/running-session.memory.ts";
import type { HarnessCatalog } from "#features/harnesses/harness-catalog.policy.ts";
import { createDeliveryRepositoryMemory } from "#features/messaging/delivery.repository.memory.ts";
import type { DeliveryRepository } from "#features/messaging/delivery.repository.ts";
import {
  createTranscriptEdgeMemory,
  type TranscriptEdgeMemory,
} from "#features/messaging/messaging-edges.memory.ts";
import { createEpisodeRepositoryMemory } from "#features/seats/episode.repository.memory.ts";
import type { EpisodeRepository } from "#features/seats/episode.repository.ts";
import type { ExecutableLookup } from "#features/seats/executable-lookup.port.ts";
import { createPidControlMemory, type PidControlMemory } from "#features/seats/pid-control.memory.ts";
import type { ProviderTrustSettings } from "#features/seats/provider-trust.policy.ts";
import { createSeatLauncherMemory } from "#features/seats/seat-launcher.memory.ts";
import { createSeatStorageMemory, type MemoryCheckpoints } from "#features/seats/seat-storage.memory.ts";
import type { SeatStorage } from "#features/seats/seat-storage.port.ts";
import {
  createStatusTranscriptMemory,
  type StatusTranscriptMemory,
} from "#features/status/status-transcript.memory.ts";
import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";
import { createMemoryLogger, type MemoryLogger } from "#kernel/logger.memory.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import type { RoleName } from "#kernel/principal.ts";
import { createMemoryEngines, type MemoryEngines } from "./memory-engines.memory.ts";
import {
  harnessesOf,
  machineFilesOf,
  machineLookupOf,
  SEAT_ENV,
  trustSettingsOf,
} from "./memory-harness.memory.ts";
import { createMemoryJournal, type MemoryJournal } from "./memory-journal.memory.ts";
import { createMemoryLauncher, type MemoryLauncher } from "./memory-launcher.memory.ts";
import { roleNameOf } from "./memory-names.memory.ts";
import { createMemoryScopes, type MemoryScopes } from "./memory-scopes.memory.ts";

const HEX_RADIX = 16;
const UUID_LAST_GROUP_DIGITS = 12;
const HEX_DIGITS_PER_BYTE = 2;

/** What the doubles are built from: the edges a test hands in, and the faults it starts the machine with. */
interface MemoryDoublesOptions {
  readonly clock?: ManualClock;
  readonly ids?: IdSource;
  readonly roles?: readonly string[];
  readonly outbox?: DeliveryRepository;
  readonly messageTranscripts?: TranscriptEdgeMemory;
  readonly isCapping?: boolean;
  /** The host's processes by their lives, where a world has them; absent, the machine's own table. */
  readonly lives?: ProcessSignalsMemory;
  readonly harnessProfiles?: string;
  readonly hasLocalHarness?: boolean;
}

/** The disk and the clock: what the daemon keeps, and the time it keeps it by. */
interface MemoryStores {
  readonly clock: ManualClock;
  readonly logger: MemoryLogger;
  readonly ids: IdSource;
  readonly journal: MemoryJournal;
  readonly episodes: EpisodeRepository & MemoryCheckpoints;
  readonly storage: SeatStorage;
  readonly clientTokens: ClientTokenRepositoryMemory;
  readonly roles: readonly RoleName[];
  readonly tokens: TokenRepository;
  readonly declarationRows: DeclarationRepositoryMemory;
  readonly deliveries: DeliveryRepository;
  readonly messageTranscripts: TranscriptEdgeMemory;
  readonly transcripts: StatusTranscriptMemory;
  readonly runningSessions: RunningSessionMemory;
}

/**
 * The machine the daemon runs on: its PTY, its screen library, systemd, the files its harnesses live
 * in, and the settings and environment the daemon's config would read from it.
 */
interface MemoryMachine {
  readonly engines: MemoryEngines;
  readonly launcher: MemoryLauncher;
  readonly scopes: MemoryScopes;
  /** The host's processes by pid, where a pipe seat's program runs. */
  readonly pids: PidControlMemory;
  readonly harnesses: HarnessCatalog;
  readonly machineFiles: ReadonlySet<string>;
  /** The machine's files as trust and a declared start look them up. */
  readonly executables: ExecutableLookup;
  readonly trustSettings: ProviderTrustSettings;
  /** The daemon's own environment, which a declared seat inherits. */
  readonly seatEnv: Readonly<Record<string, string>>;
}

/** Randomness at the edge: a counter, so every token, mint id and session id drawn is distinct. */
function createCountingIdSource(): IdSource {
  let drawn = 0;
  return {
    uuid(): string {
      drawn += 1;
      return `00000000-0000-4000-8000-${drawn.toString(HEX_RADIX).padStart(UUID_LAST_GROUP_DIGITS, "0")}`;
    },
    token(bytes: TokenBytes): string {
      drawn += 1;
      return drawn.toString(HEX_RADIX).padStart(bytes * HEX_DIGITS_PER_BYTE, "0");
    },
  };
}

function createMemoryStores(options: MemoryDoublesOptions | undefined): MemoryStores {
  const clock = options?.clock ?? createManualClock();
  const logger = createMemoryLogger();
  const ids = options?.ids ?? createCountingIdSource();
  const journal = createMemoryJournal(clock);
  const episodes = createEpisodeRepositoryMemory();
  // Undoes the episodes and the journal together, as the root's SQLite storage does.
  const storage = createSeatStorageMemory({ covers: [episodes, journal] });
  const clientTokens = createClientTokenRepositoryMemory();
  const roles = (options?.roles ?? []).map(roleNameOf);
  const tokens = createTokenRepositoryMemory();
  const declarationRows = createDeclarationRepositoryMemory();
  const deliveries = options?.outbox ?? createDeliveryRepositoryMemory();
  const messageTranscripts = options?.messageTranscripts ?? createTranscriptEdgeMemory();
  const transcripts = createStatusTranscriptMemory();
  const runningSessions = createRunningSessionMemory();
  return {
    clock,
    logger,
    ids,
    journal,
    episodes,
    storage,
    clientTokens,
    roles,
    tokens,
    declarationRows,
    deliveries,
    messageTranscripts,
    transcripts,
    runningSessions,
  };
}

function createMemoryMachine(options: MemoryDoublesOptions | undefined, clock: ManualClock): MemoryMachine {
  const engines = createMemoryEngines();
  const launcher = createMemoryLauncher(createSeatLauncherMemory({ firstPid: 4000 }));
  const pids = createPidControlMemory({ lives: options?.lives, now: () => clock.now() });
  const scopes = createMemoryScopes({
    isCapping: options?.isCapping ?? false,
    endLeader: (pid: number): void => pids.end(pid),
  });
  const harnesses = harnessesOf(options?.harnessProfiles);
  // Every harness a profile names is installed in /usr/bin, the local one only when the test says so.
  const machineFiles = machineFilesOf(harnesses, options?.hasLocalHarness === true);
  return {
    engines,
    launcher,
    scopes,
    pids,
    harnesses,
    machineFiles,
    executables: machineLookupOf(machineFiles),
    trustSettings: trustSettingsOf(harnesses),
    seatEnv: SEAT_ENV,
  };
}

export type MemoryDoubles = MemoryStores & MemoryMachine;

/** Every edge the memory world stands on, built in the order the daemon meets them. */
export function createMemoryDoubles(options: MemoryDoublesOptions | undefined): MemoryDoubles {
  const stores = createMemoryStores(options);
  const machine = createMemoryMachine(options, stores.clock);
  return { ...stores, ...machine };
}
