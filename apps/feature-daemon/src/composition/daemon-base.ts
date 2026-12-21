import type { ContainmentMembership } from "@seatd/host/containment-membership.port";
import type { HostFacts } from "@seatd/host/host-facts.port";
import type { HostPlatform } from "@seatd/host/host-platform";
import type { HostService } from "@seatd/host/host-service.port";
import { createProcessSignals } from "@seatd/host/posix/process-signals.adapter";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { HeldLease, LeaseRefused, SocketLease } from "@seatd/host/socket-lease.port";
import { createBunTerminalAdapter } from "#adapters/bun-terminal/seat-launcher.adapter.ts";
import { createCryptoIdSource } from "#adapters/crypto-id-source/crypto-id-source.adapter.ts";
import { ensureRootFolder, prepareRootFolder } from "#adapters/host-files/root-folder.adapter.ts";
import { createJsonLogger } from "#adapters/json-logger/json-logger.adapter.ts";
import { createRioScreenEngineFactory } from "#adapters/rio-screen/rio-screen.adapter.ts";
import { createSystemClock } from "#adapters/system-clock/system-clock.adapter.ts";
import { createTerminalHolderAdapter } from "#adapters/terminal-holder/terminal-holder.adapter.ts";
import {
  createProcessObserver,
  type ProcessObserver,
} from "#adapters/transcripts/process-observation.adapter.ts";
import { SESSION_START_REACH_MS } from "#adapters/transcripts/transcript-locator.adapter.ts";
import type { AccessService } from "#features/access/access.service.ts";
import type { DaemonService } from "#features/daemon/daemon.service.ts";
import type { ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import {
  createHeldTerminals,
  DEFAULT_HOLDING_LIMITS,
  type HeldTerminals,
} from "#features/seats/held-terminals.service.ts";
import type { SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { TerminalHolder } from "#features/seats/terminal-holder.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { IdSource } from "#kernel/id-source.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import { err, ok, type Result } from "#kernel/result.ts";
import { createDaemonAccess, createRevocationPost, type RevocationPost } from "./daemon-access.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { openStorage, type Storage } from "./daemon-storage.ts";
import { deferStep } from "./disposal-steps.ts";
import { holderLaunch } from "./own-build.ts";
import { droppedEnvironmentDenylistDefaultsOf } from "./runtime-settings.ts";
import { createSeatProcessLog, type SeatProcessLog } from "./seat-process-log.ts";
import { type LeaderStart, leaderStartOfHost, leaderStartOfObserver } from "./seat-process-start.ts";

type LauncherFactory = () => SeatLauncher;
type HolderFactory = () => TerminalHolder;

/** Where the seats' terminals live: the launcher the seat service starts them through, and the holder's side of it. */
interface SeatTerminals {
  readonly launcher: SeatLauncher;
  readonly holding: HeldTerminals | undefined;
}

/** The holder a caller hands in, or the one beside `holder.sock` unless the config turns the holder off. */
function holderOf(
  config: DaemonConfig,
  edges: BaseEdges,
  parts: { readonly clock: Clock; readonly logger: Logger },
): TerminalHolder | undefined {
  if (edges.holder !== undefined) {
    return edges.holder();
  }
  if (config.terminalHolder === "off") {
    return undefined;
  }
  return createTerminalHolderAdapter({
    rootDir: config.rootDir,
    isManaged: config.isManaged,
    holderMissing: edges.host.holderMissing,
    launch: holderLaunch(config.rootDir, config.managerVariables),
    logger: parts.logger,
    clock: parts.clock,
  });
}

/**
 * A launcher a caller hands in runs the seats in this process, as a test's sim and replay backends do.
 * Otherwise they run in the terminal holder unless the config turns it off, and then in this process's
 * own terminals (20-terminal-holder.md section 6.5).
 */
function seatTerminalsOf(
  config: DaemonConfig,
  edges: BaseEdges,
  parts: { readonly clock: Clock; readonly logger: Logger },
): SeatTerminals {
  if (edges.launcher !== undefined) {
    return { launcher: edges.launcher(), holding: undefined };
  }
  const holder = holderOf(config, edges, parts);
  if (holder === undefined) {
    return { launcher: createBunTerminalAdapter(), holding: undefined };
  }
  const holding = createHeldTerminals({
    holder,
    clock: parts.clock,
    logger: parts.logger,
    limits: DEFAULT_HOLDING_LIMITS,
    // The holder is a real process whatever a test scripts of the seats', so the host's own facts name it.
    processes: createProcessSignals({ facts: edges.host.facts }),
  });
  return { launcher: holding.launcher, holding };
}

/**
 * How a seat's leader is dated: from the host's facts for that one process, or, when a test gave its own observer and
 * no facts, from that observer, since its processes are scripted and the host's facts would read other ones.
 */
function leaderStartOf(edges: BaseEdges, processFacts: ProcessFacts): LeaderStart {
  if (edges.processObserver !== undefined && edges.processFacts === undefined) {
    return leaderStartOfObserver(edges.processObserver);
  }
  return leaderStartOfHost({ facts: processFacts, membership: edges.host.membership });
}

/**
 * The first lines of each start. Under launchd, whose job moves the last daemon.log aside at each start, the first
 * opens the file and says which process this is and whether the manager runs it, as systemd's own start line does
 * in the journal on Linux. A custom environment denylist replaces the loader-variable defaults, so what it
 * dropped is said once beside it.
 */
function announceStart(config: DaemonConfig, edges: BaseEdges, logger: Logger): void {
  logger.info("the daemon is starting", {
    pid: config.pid,
    platform: edges.host.platform,
    root: config.rootDir,
    isManaged: config.isManaged,
    watchdogLimitMs: edges.host.service.watchdogLimit() ?? null,
  });
  const dropped = droppedEnvironmentDenylistDefaultsOf(config.seatLimits.envDenylist);
  if (dropped.length > 0) {
    logger.warn("the custom environment denylist drops loader-variable defaults; seats may inherit them", {
      dropped,
    });
  }
}

function idempotentLease(inner: HeldLease): HeldLease {
  let isReleased = false;
  return {
    [Symbol.asyncDispose]: async (): Promise<void> => {
      if (isReleased) {
        return;
      }
      isReleased = true;
      await inner[Symbol.asyncDispose]();
    },
  };
}

/**
 * Hands the single-instance lease already acquired ahead of storage to the daemon lifecycle once,
 * and ensures stack disposal releases it if startup fails or the daemon exits without releasing it.
 */
function createPreAcquiredLease(held: HeldLease, stack: AsyncDisposableStack): SocketLease {
  const box = { lease: idempotentLease(held) };
  let isHandedOver = false;
  deferStep(stack, "the single-instance lease", async (): Promise<void> => {
    await box.lease[Symbol.asyncDispose]();
  });
  return {
    acquire: (socketPath: string): Promise<Result<HeldLease, LeaseRefused>> => {
      if (!isHandedOver) {
        isHandedOver = true;
        return Promise.resolve(ok(box.lease));
      }
      return Promise.resolve(
        err({
          reason: "held",
          detail: `the single-instance lease for ${socketPath} was already handed to this daemon`,
        }),
      );
    },
  };
}

/**
 * The host the daemon runs on: how it reads processes, the machine's facts, the one-daemon lease and the service
 * manager. The entry builds it from composition/platform.ts; a test hands in memory ones where it needs them.
 */
export interface RootHost {
  /** Which platform this is, which the seats' containment is chosen for. */
  readonly platform: HostPlatform;
  readonly facts: ProcessFacts;
  readonly membership: ContainmentMembership;
  readonly machine: HostFacts;
  readonly lease: SocketLease;
  readonly service: HostService;
  /** What a managed daemon that finds no holder says first: the manager's holder job, as the platform names it. */
  readonly holderMissing: string;
}

/** The edges a caller may substitute for the real ones, as `DaemonRootParts` names them. */
export interface BaseEdges {
  readonly host: RootHost;
  /**
   * A test's own observer in place of the host's, as one over a scripted process table. A seat's processes are then
   * asked of it in this process, since a scripted world crosses no process boundary.
   */
  readonly processObserver?: ProcessObserver | undefined;
  readonly clock?: Clock | undefined;
  readonly screenEngines?: ScreenEngineFactory | undefined;
  readonly storage?: "sqlite" | "memory" | undefined;
  readonly launcher?: LauncherFactory | undefined;
  /** The terminal holder to reach in place of the one beside `holder.sock`, as a test's memory holder. */
  readonly holder?: HolderFactory | undefined;
  /** Where log lines go in place of standard error, as a test's memory logger. */
  readonly logger?: Logger | undefined;
  /** What the host says about its processes, in place of the platform's own, as a test's memory table. */
  readonly processFacts?: ProcessFacts | undefined;
}

/** What the base is built over: the edges, and the stack whose disposal closes what it opens. */
export interface BaseOptions {
  readonly edges: BaseEdges;
  readonly stack: AsyncDisposableStack;
}

/** What every other part of the graph stands on: the edges, the storage, the seat process log and access. */
export interface RootBase {
  /** The host the daemon runs on. */
  readonly host: RootHost;
  readonly processObserver: ProcessObserver;
  /**
   * Where the fleet reads a seat's processes: undefined for the host's own, which the seat reader reads in its own
   * process; the edge's observer when a caller gave one.
   */
  readonly givenObserver: ProcessObserver | undefined;
  /** What the host says about one process, for the platform the daemon runs on. */
  readonly processFacts: ProcessFacts;
  /** When a seat's leader began, read from that one process: a test's observer's when it gave one and no facts. */
  readonly leaderStart: LeaderStart;
  readonly clock: Clock;
  readonly ids: IdSource;
  readonly logger: Logger;
  readonly screenEngines: ScreenEngineFactory;
  readonly storage: Storage;
  /** Every seat process is launched, and its episode opened, through this log. */
  readonly seatProcesses: SeatProcessLog;
  /** The terminal holder's side of the launcher, or undefined when the seats run in this process. */
  readonly holding: HeldTerminals | undefined;
  readonly access: AccessService;
  readonly revocation: RevocationPost;
}

/**
 * The daemon service closes a loop with the pieces built before it: the server and the messaging
 * bridge ask whether it is ready, and it holds the server. They read it through this slot, which the
 * root fills once the daemon exists, so no factory changes and the loop closes in one place.
 */
export interface DaemonSlot {
  service: DaemonService | undefined;
}

export function createDaemonSlot(): DaemonSlot {
  return { service: undefined };
}

/** Whether the daemon exists and serves: it does not before it is built, and not once it quiesces. */
export function isDaemonReady(slot: DaemonSlot): boolean {
  return slot.service?.state().kind === "ready";
}

/**
 * The infrastructure, in the order the daemon needs it. The screen library opens first: a daemon that
 * could not draw a seat's screen fails here, with the place it looked and why, before it touches its
 * root folder or database, takes the lease, binds the socket or publishes a token. The single-instance lease is
 * taken before anything in the root changes, so a start refused on a root another program holds leaves that folder's
 * mode as it was (#157); the folder is owner-only once the lease is held, before the socket binds. The lease is held
 * BEFORE SQLite opens and runs migrations so two concurrent starts can never race migrations.
 */
export async function buildBase(
  config: DaemonConfig,
  options: BaseOptions,
): Promise<Result<RootBase, LeaseRefused>> {
  const { edges, stack } = options;
  const clock = edges.clock ?? createSystemClock();
  const ids = createCryptoIdSource();
  const logger = edges.logger ?? createJsonLogger({ sink: Bun.stderr, level: config.logLevel });
  announceStart(config, edges, logger);
  const screenEngines =
    edges.screenEngines ??
    createRioScreenEngineFactory({
      libraryPath: config.screenEngineLibrary,
      scrollback: config.scrollbackLines,
    });
  ensureRootFolder(config.rootDir);
  const acquired = await edges.host.lease.acquire(config.socketPath);
  if (!acquired.ok) {
    logger.error("socket lease refused", {
      reason: acquired.error.reason,
      detail: acquired.error.detail,
    });
    return err(acquired.error);
  }
  const lease = createPreAcquiredLease(acquired.value, stack);
  prepareRootFolder(config.rootDir);
  const now = (): number => clock.now();
  const storage = openStorage({ kind: edges.storage, databasePath: config.databasePath, logger, now }, stack);
  const terminals = seatTerminalsOf(config, edges, { clock, logger });
  // Every seat process is launched, and its episode opened, through this log, so the transcript lookup
  // knows each seat process this run started, where it works as its harness profile reads its launch,
  // and whether it still runs, and compares a rollout found from a process start against all of them.
  const seatProcesses = createSeatProcessLog({
    episodes: storage.episodes,
    launcher: terminals.launcher,
    harnesses: config.harnesses,
    reachMs: SESSION_START_REACH_MS,
    logger,
    now,
  });
  const access = createDaemonAccess({ config, ids, journal: storage.journal, clock, logger });
  const host: RootHost = { ...edges.host, lease };
  const processFacts = edges.processFacts ?? host.facts;
  return ok({
    host,
    processObserver:
      edges.processObserver ?? createProcessObserver({ facts: processFacts, membership: host.membership }),
    givenObserver: edges.processObserver,
    processFacts,
    leaderStart: leaderStartOf(edges, processFacts),
    clock,
    ids,
    logger,
    screenEngines,
    storage,
    seatProcesses,
    holding: terminals.holding,
    access,
    revocation: createRevocationPost(),
  });
}
