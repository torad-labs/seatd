import type { ProcessSignalsMemory } from "@seatd/host/process-signals.memory";
import { seatCapCeilingsOf } from "#composition/cap-ceilings.ts";
import { nudgingParents } from "#composition/child-seat-nudges.ts";
import {
  createRevocationPost,
  createSeatCredentials,
  type RevocationPost,
} from "#composition/daemon-access.ts";
import { harnessOfSeat } from "#composition/fleet-bridges.ts";
import {
  createReplySlot,
  createSeatChangeFeed,
  createSeatDraftSubmit,
  createSeatScreenService,
  createSeatSubmit,
  type SeatChangeFeed,
  seatNoticesOf,
  seatScreensOf,
} from "#composition/seat-bridges.ts";
import { launchingOn } from "#composition/seat-launcher-lives.memory.ts";
import {
  type AccessService,
  createAccessService,
  DEFAULT_ATTACH_TOKEN_LIMITS,
} from "#features/access/access.service.ts";
import { DEFAULT_EVENT_LIMITS } from "#features/events/event.types.ts";
import { createEventService, type EventService } from "#features/events/events.service.ts";
import type { HarnessProfile } from "#features/harnesses/harness.types.ts";
import type { ScreenService } from "#features/screen/screen.service.ts";
import { type EpisodeExtensions, NO_REPLY_FIELDS } from "#features/seats/episode-extensions.port.ts";
import { createSeatRepositoryMemory } from "#features/seats/seat.repository.memory.ts";
import { createSeatService, type SeatLimits, type SeatService } from "#features/seats/seat.service.ts";
import type { SeatCredentials } from "#features/seats/seat-credentials.port.ts";
import type { SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { SeatOutputLogs } from "#features/seats/seat-output-log.port.ts";
import type { DraftSubmitService } from "#features/submit/draft-submit.service.ts";
import type { SubmitService } from "#features/submit/submit.service.ts";
import type { SubmitLimits } from "#features/submit/submit.types.ts";
import { createSeatInputGate, type SeatInputGate } from "#kernel/seat-input-gate.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { MemoryDoubles } from "./memory-doubles.memory.ts";
import { absolutePathOf } from "./memory-names.memory.ts";

const DEFAULT_MAX_SEATS = 8;

/** The legacy's submit defaults: 3 attempts, 2 s waits, 5 ms polls. */
const MEMORY_SUBMIT_LIMITS: SubmitLimits = { maxAttempts: 3, waitMs: 2000, pollMs: 5 };

/** What the seat service is wired to, built before it. */
interface SeatWiring {
  readonly credentials: SeatCredentials;
  readonly screens: ScreenService;
  readonly events: EventService;
  readonly seatInput: SeatInputGate;
  readonly seatChanges: SeatChangeFeed;
}

/** The options of the memory world that reach the core. */
interface MemoryCoreOptions {
  readonly maxSeats?: number;
  readonly nameMaxBytes?: number;
  readonly episodeExtensions?: EpisodeExtensions;
  /** The host's processes, on which each process the launcher starts runs as a life of its pid. */
  readonly lives?: ProcessSignalsMemory;
  /** The daemon's own pid, for a world where a seat's leader is the daemon itself. */
  readonly daemonPid?: number;
  /** Where spawns that ask for one copy their output; absent, this core writes no output logs. */
  readonly outputLogs?: SeatOutputLogs;
}

/** The launcher the seat service is handed: one whose processes run on `lives`, where the world has them. */
function launcherOn(launcher: SeatLauncher, lives: ProcessSignalsMemory | undefined): SeatLauncher {
  if (lives === undefined) {
    return launcher;
  }
  return launchingOn(launcher, lives);
}

function createMemoryAccess(doubles: MemoryDoubles): AccessService {
  return createAccessService({
    tokens: doubles.tokens,
    clientTokens: doubles.clientTokens,
    roles: doubles.roles,
    journal: doubles.journal,
    ids: doubles.ids,
    clock: doubles.clock,
    limits: DEFAULT_ATTACH_TOKEN_LIMITS,
    logger: doubles.logger,
  });
}

/** The caps every seat's scope runs under here, which are also the most a spawn may ask of its own. */
const MEMORY_SCOPE_LIMITS = { memoryHigh: "4G", memoryMax: "6G", memorySwapMax: "1G" };

/** Longer than any test turns its clock, so a scan a test holds is waited for until the test lets it go. */
const MEMORY_SCAN_WAIT_MS = 3_600_000;

function memorySeatLimits(maxSeats: number | undefined, nameMaxBytes: number | undefined): SeatLimits {
  return {
    maxSeats: maxSeats ?? DEFAULT_MAX_SEATS,
    nameMaxBytes,
    scopeStops: { attemptLimit: 5, retryDelayMs: 2000 },
    scopeLimits: MEMORY_SCOPE_LIMITS,
    capCeilings: seatCapCeilingsOf({}, { scopeLimits: MEMORY_SCOPE_LIMITS, hostMemoryBytes: undefined }),
    survivorScanTimeoutMs: MEMORY_SCAN_WAIT_MS,
    checkpointIntervalMs: 30_000,
    defaultWorkDir: absolutePathOf("/srv/seatd"),
  };
}

function createMemorySeats(
  doubles: MemoryDoubles,
  wiring: SeatWiring,
  options: MemoryCoreOptions | undefined,
): SeatService {
  const { events, screens, seatChanges } = wiring;
  return createSeatService({
    pipeGeneration: "memory",
    launcher: launcherOn(doubles.launcher, options?.lives),
    lives: options?.lives,
    pids: doubles.pids,
    daemonPid: options?.daemonPid,
    outputLogs: options?.outputLogs,
    holding: undefined,
    scopes: doubles.scopes,
    membership: doubles.scopes.membership,
    registry: createSeatRepositoryMemory(),
    episodes: doubles.episodes,
    journal: doubles.journal,
    storage: doubles.storage,
    credentials: wiring.credentials,
    screens: seatScreensOf(screens),
    facts: seatChanges,
    extensions: options?.episodeExtensions ?? { opened: () => NO_REPLY_FIELDS },
    notices: seatNoticesOf(events),
    trust: { settings: doubles.trustSettings, files: doubles.executables },
    clock: doubles.clock,
    logger: doubles.logger,
    limits: memorySeatLimits(options?.maxSeats, options?.nameMaxBytes),
    seatInput: wiring.seatInput,
  });
}

/** The services every other one stands on: access and revocation, events, screens, seats and submit. */
export interface MemoryCore {
  readonly access: AccessService;
  readonly revocation: RevocationPost;
  readonly events: EventService;
  readonly screens: ScreenService;
  readonly seatInput: SeatInputGate;
  readonly seats: SeatService;
  readonly submit: SubmitService;
  readonly draftSubmit: DraftSubmitService;
  /** Every change to a seat's record or screen, which the server's waiting calls watch. */
  readonly seatChanges: SeatChangeFeed;
  /** A seat's screen is read as the harness its executable is, declared or not. */
  harnessOf(seat: SeatName): HarnessProfile | undefined;
}

/** The core, wired through the root's own bridges (`seat-bridges.ts`, `daemon-access.ts`). */
export function createMemoryCore(doubles: MemoryDoubles, options: MemoryCoreOptions | undefined): MemoryCore {
  const { clock, logger } = doubles;
  const revocation = createRevocationPost();
  const access = createMemoryAccess(doubles);
  let seatsOrUndefined: SeatService | undefined;
  const events = nudgingParents(
    createEventService({ limits: DEFAULT_EVENT_LIMITS, logger }),
    () => seatsOrUndefined,
  );
  const replies = createReplySlot();
  const screens = createSeatScreenService({ engines: doubles.engines, events, replies, clock, logger });
  const credentials = createSeatCredentials(access, revocation);
  const seatInput = createSeatInputGate();
  const seatChanges = createSeatChangeFeed(logger);
  const seats = createMemorySeats(doubles, { credentials, screens, events, seatInput, seatChanges }, options);
  replies.sink = seats;
  seatsOrUndefined = seats;
  const harnessOf = (seat: SeatName): HarnessProfile | undefined =>
    harnessOfSeat(seat, { seats, harnesses: doubles.harnesses });
  const submitDeps = { seats, screens, seatInput, harnessOf, clock, limits: MEMORY_SUBMIT_LIMITS };
  const submit = createSeatSubmit(submitDeps);
  const draftSubmit = createSeatDraftSubmit(submitDeps);
  return {
    access,
    revocation,
    events,
    screens,
    seatInput,
    seats,
    submit,
    draftSubmit,
    seatChanges,
    harnessOf,
  };
}
