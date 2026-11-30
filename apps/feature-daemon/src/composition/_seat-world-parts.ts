import {
  type AccessService,
  createAccessService,
  DEFAULT_ATTACH_TOKEN_LIMITS,
} from "#features/access/access.service.ts";
import { createClientTokenRepositoryMemory } from "#features/access/client-token.repository.memory.ts";
import { createTokenRepositoryMemory } from "#features/access/token.repository.memory.ts";
import { DEFAULT_EVENT_LIMITS } from "#features/events/event.types.ts";
import { createEventService, type EventService } from "#features/events/events.service.ts";
import {
  ATTACH_OBSERVER_LIMITS,
  createMemoryObserver,
  type MemoryObserver,
} from "#features/events/seat-observer.memory.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import type { ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import type { EpisodeRepository, TerminalStamp } from "#features/seats/episode.repository.ts";
import { type EpisodeExtensions, NO_EPISODE_EXTENSIONS } from "#features/seats/episode-extensions.port.ts";
import { createSeatRepositoryMemory } from "#features/seats/seat.repository.memory.ts";
import {
  createSeatService,
  type ProviderTrust,
  type SeatLimits,
  type SeatService,
  type SeatServiceDeps,
  type SpawnedSeat,
} from "#features/seats/seat.service.ts";
import type { SpawnRequest } from "#features/seats/seat.types.ts";
import type { SeatCredentials } from "#features/seats/seat-credentials.port.ts";
import type { SeatHolding } from "#features/seats/seat-holding.port.ts";
import type { MemoryProcess, SeatLauncherMemory } from "#features/seats/seat-launcher.memory.ts";
import type { SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { SeatScopesMemory } from "#features/seats/seat-scopes.memory.ts";
import type { SeatScopes, SurvivorScan } from "#features/seats/seat-scopes.port.ts";
import type { SeatStorage } from "#features/seats/seat-storage.port.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { IdSource, TokenBytes } from "#kernel/id-source.port.ts";
import type { JournalRepository, StoredJournalEntry } from "#kernel/journal.repository.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { ManualClock } from "#kernel/manual-clock.memory.ts";
import { createSeatInputGate, type SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { seatCapCeilingsOf } from "./cap-ceilings.ts";
import { createReplySlot, createSeatScreenService, seatNoticesOf, seatScreensOf } from "./seat-bridges.ts";

/*
 * The parts of the seat world that need nothing of its own types: the counting ids, the trust and
 * limits a test daemon runs with, a held survivor scan, and the real access, events, screen and seat
 * services wired the way the daemon root wires them (`daemon-root.ts`).
 */

/** The executables provider trust finds on this machine. */
const MACHINE_FILES: ReadonlySet<string> = new Set(["/usr/bin/claude", "/bin/bash"]);

/** How many seats a world holds unless its test says otherwise. */
const DEFAULT_MAX_SEATS = 3;

/** The radix a counter is written in, and how many digits the last group of a uuid has. */
const HEX_RADIX = 16;
const UUID_TAIL_DIGITS = 12;

function absolute(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`test path ${raw} is not absolute`);
  }
  return parsed.value;
}

/** What the services are wired over: the edges, which are fakes, and the stores the seat service writes. */
interface SeatServiceWiring {
  readonly clock: ManualClock;
  readonly logger: Logger;
  readonly ids: IdSource;
  readonly journal: JournalRepository;
  readonly episodes: EpisodeRepository;
  readonly storage: SeatStorage;
  readonly launcher: SeatLauncher;
  /** The terminal holder's side of the launcher, when the world's seats run in one. */
  readonly holding: SeatHolding | undefined;
  readonly scopes: SeatScopes & Pick<SeatScopesMemory, "membership">;
  readonly engines: ScreenEngineFactory;
  readonly limits: SeatLimits;
  readonly extensions: EpisodeExtensions | undefined;
  /** Renames, host process control, and profile model switch for pipe seats. */
  readonly names?: Pick<SeatServiceDeps, "seatNames" | "onNameFolded" | "pids" | "pipeModelSwitchOf">;
}

function createWorldAccess(wiring: SeatServiceWiring): AccessService {
  return createAccessService({
    tokens: createTokenRepositoryMemory(),
    clientTokens: createClientTokenRepositoryMemory(),
    roles: [],
    journal: wiring.journal,
    ids: wiring.ids,
    clock: wiring.clock,
    limits: DEFAULT_ATTACH_TOKEN_LIMITS,
    logger: wiring.logger,
  });
}

/** A seat's token, from access, without the root's revocation delivery post. */
function credentialsOf(access: AccessService): SeatCredentials {
  return {
    mint: (seat: SeatName): string => access.mintSeatToken(seat),
    restore: (seat: SeatName, token: string): void => {
      access.restoreSeatToken(seat, token);
    },
    isFree: (seat: SeatName, token: string): boolean => access.isSeatTokenFree(seat, token),
    revoke: (seat: SeatName): void => {
      access.revokeSeat(seat);
    },
  };
}

/** What a new observer is handed first: the seat's retained history, or nothing. */
function replayOf(isReplayed: boolean): "history" | "none" {
  if (isReplayed) {
    return "history";
  }
  return "none";
}

/** An attach observer of the seat's events, taking output as raw attach does. */
function observerOf(events: EventService, seat: SeatName, isReplayed: boolean): MemoryObserver {
  const observer = createMemoryObserver({ shouldReceiveOutput: true, ...ATTACH_OBSERVER_LIMITS });
  const subscribed = events.subscribe(seat, { observer, replay: replayOf(isReplayed) });
  if (!subscribed.ok) {
    throw new Error(`no room to observe ${seat}`);
  }
  return observer;
}

/** What the world's probes read: the services, the launcher and the disk. */
interface WorldProbeDeps {
  readonly seats: SeatService;
  readonly access: AccessService;
  readonly events: EventService;
  readonly launcher: SeatLauncherMemory;
  readonly episodes: EpisodeRepository;
  readonly journal: { lines(): readonly StoredJournalEntry[] };
}

/** The caps every test seat's scope runs under, which are also the most a test spawn may ask of its own. */
const TEST_SCOPE_LIMITS = { memoryHigh: "4G", memoryMax: "6G", memorySwapMax: "1G" };

/** The seat world's wall clock starts here, so every stamp it makes is a distinct moment after it. */
export const WORLD_START_MS = 1_000_000;

/** What the seat service reads from the machine: the allowlisted providers, and the files they are found in. */
export const PROVIDER_TRUST: ProviderTrust = {
  settings: {
    allowlist: ["claude", "codex"],
    localHarnessBasename: "openclaw",
    localHarnessOverride: undefined,
    providerBinDirOverride: undefined,
    daemonExecutableDir: undefined,
    homeDir: "/home/op",
  },
  files: {
    isRegularFile: (path: AbsolutePath): boolean => MACHINE_FILES.has(path),
    isDirectory: (): boolean => false,
    realPathOf: (path: AbsolutePath): AbsolutePath | undefined => {
      if (MACHINE_FILES.has(path)) {
        return path;
      }
    },
  },
};

/** The seat limits a test daemon runs with: the legacy's defaults, at the seat count the test asks for. */
export function seatLimitsOf(maxSeats: number | undefined): SeatLimits {
  return {
    maxSeats: maxSeats ?? DEFAULT_MAX_SEATS,
    scopeStops: { attemptLimit: 5, retryDelayMs: 2000 },
    scopeLimits: TEST_SCOPE_LIMITS,
    capCeilings: seatCapCeilingsOf({}, { scopeLimits: TEST_SCOPE_LIMITS, hostMemoryBytes: undefined }),
    survivorScanTimeoutMs: 1200,
    checkpointIntervalMs: 30_000,
    defaultWorkDir: absolute("/srv/seatd"),
  };
}

/** Randomness at the edge: a counter, so every token and window id drawn is distinct. */
export function createCountingIds(): IdSource {
  let drawn = 0;
  return {
    uuid: (): string => {
      drawn += 1;
      return `00000000-0000-4000-8000-${drawn.toString(HEX_RADIX).padStart(UUID_TAIL_DIGITS, "0")}`;
    },
    token: (bytes: TokenBytes): string => {
      drawn += 1;
      return drawn.toString(HEX_RADIX).padStart(bytes * 2, "0");
    },
  };
}

/** The scopes, with every survivor scan held until `heldScan` resolves, as a slow `systemctl` holds it. */
export function withHeldSurvivorScan(
  scopes: SeatScopesMemory,
  heldScan: Promise<void> | undefined,
): SeatServiceWiring["scopes"] {
  if (heldScan === undefined) {
    return scopes;
  }
  return {
    ...scopes,
    listSurvivors: async (timeoutMs: number): Promise<SurvivorScan> => {
      await heldScan;
      return scopes.listSurvivors(timeoutMs);
    },
  };
}

/** The services a world is made of. */
export interface SeatServices {
  readonly access: AccessService;
  readonly events: EventService;
  readonly screens: ScreenService;
  readonly seatInput: SeatInputGate;
  readonly seats: SeatService;
}

/** The real services over the edges, wired as the root wires them, with no extension unless one is handed in. */
export function wireSeatServices(wiring: SeatServiceWiring): SeatServices {
  const { clock, logger } = wiring;
  const access = createWorldAccess(wiring);
  const events = createEventService({ limits: DEFAULT_EVENT_LIMITS, logger });
  const replies = createReplySlot();
  const screens = createSeatScreenService({ engines: wiring.engines, events, replies, clock, logger });
  const seatInput = createSeatInputGate();
  const seats = createSeatService({
    launcher: wiring.launcher,
    holding: wiring.holding,
    scopes: wiring.scopes,
    membership: wiring.scopes.membership,
    registry: createSeatRepositoryMemory(),
    episodes: wiring.episodes,
    journal: wiring.journal,
    storage: wiring.storage,
    credentials: credentialsOf(access),
    screens: seatScreensOf(screens),
    extensions: wiring.extensions ?? NO_EPISODE_EXTENSIONS,
    notices: seatNoticesOf(events),
    trust: PROVIDER_TRUST,
    clock,
    logger,
    limits: wiring.limits,
    seatInput,
    ...wiring.names,
  });
  replies.sink = seats;
  return { access, events, screens, seatInput, seats };
}

/** What a test asks of a world beyond its services: spawns, processes, observers, tokens, stamps and the journal's kinds. */
export interface WorldProbes {
  /** Spawns as the request asks and hands back the spawn, or throws with the refusal. */
  spawned(request: SpawnRequest): Promise<SpawnedSeat>;
  /** The process a spawn started. */
  processOf(spawned: SpawnedSeat): MemoryProcess;
  /** An attach observer of the seat's events from now on, taking output as raw attach does. */
  watch(seat: SeatName): MemoryObserver;
  /** An observer subscribed with the seat's retained events replayed first, as raw attach subscribes. */
  replay(seat: SeatName): MemoryObserver;
  /** Whether access still takes the token. */
  isTokenLive(token: string): boolean;
  /** How the episode ended, as the disk holds it, or undefined while it is open. */
  stampOf(episode: EpisodeId | undefined): TerminalStamp | undefined;
  /** The kinds of the journal's lines, oldest first. */
  journalKinds(): readonly string[];
}

export function createWorldProbes(deps: WorldProbeDeps): WorldProbes {
  const { seats, access, events, launcher, episodes, journal } = deps;
  return {
    spawned: async (request: SpawnRequest): Promise<SpawnedSeat> => {
      const result = await seats.spawn(request);
      if (!result.ok) {
        throw new Error(`spawn refused: ${JSON.stringify(result.error)}`);
      }
      return result.value;
    },
    processOf: (spawned: SpawnedSeat): MemoryProcess => {
      const found = launcher.processes.find((candidate) => candidate.pid === spawned.pid);
      if (found === undefined) {
        throw new Error(`no process ${spawned.pid}`);
      }
      return found;
    },
    watch: (seat: SeatName): MemoryObserver => observerOf(events, seat, false),
    replay: (seat: SeatName): MemoryObserver => observerOf(events, seat, true),
    isTokenLive: (token: string): boolean => access.authenticate(token).ok,
    stampOf: (episode: EpisodeId | undefined): TerminalStamp | undefined => {
      if (episode === undefined) {
        return;
      }
      return episodes.get(episode)?.terminal;
    },
    journalKinds: (): readonly string[] => journal.lines().map((line) => line.kind),
  };
}
