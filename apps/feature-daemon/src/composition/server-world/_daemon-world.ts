import {
  createHostServiceMemory,
  type HostServiceMemory,
  type ManagerMessage,
} from "@seatd/host/host-service.memory";
import { createSocketLeaseMemory, type SocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import type { DaemonExitCode, DaemonService } from "#features/daemon/daemon.service.ts";
import { createDaemonRunRepositoryMemory } from "#features/daemon/daemon-run.repository.memory.ts";
import type { DaemonRunRepository } from "#features/daemon/daemon-run.repository.ts";
import { createDaemonServerMemory, type DaemonServerMemory } from "#features/daemon/daemon-server.memory.ts";
import {
  createShutdownSignalsMemory,
  type ShutdownSignalsMemory,
} from "#features/daemon/shutdown-signals.memory.ts";
import type { MemoryProcess } from "#features/seats/seat-launcher.memory.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import { createManualClock, type ManualClock } from "#kernel/manual-clock.memory.ts";
import { parseSeatName, type SeatName } from "#kernel/seat-name.ts";
import { createMemoryFeatures, type MemoryFeatures } from "./feature-ports.memory.ts";

/*
 * The daemon's lifecycle (06-state-machines.md, section 2) as the memory world runs it: the real
 * daemon service over the real seat service and the real access service, wired as the daemon root
 * wires them. The daemon's tests live in this folder, beside the world that builds that graph, because
 * a test inside `features/daemon` may import no other feature. Only the edges are fakes: the PTY,
 * the user's containment, the disk, the socket lease, the service manager, the process's signals and the clock. The
 * server stands in through its port, so a test can hold a verb in flight or make the close fail.
 */

const SOCKET_PATH = "/home/seat/.torad/seatd.sock";
const OPEN_EPISODE_PID = 31_337;
/** How many turns of pending promise work `until` lets pass before it gives up. */
const MAX_UNTIL_TURNS = 1000;
const SETTLE_TURNS = 100;

function seatNamed(raw: string): SeatName {
  const parsed = parseSeatName(raw);
  if (!parsed.ok) {
    throw new Error(`bad seat name in test: ${raw}`);
  }
  return parsed.value;
}

/** What outlives one daemon process: the clock and the run markers on disk. */
export interface Host {
  readonly clock: ManualClock;
  readonly runs: DaemonRunRepository;
}

export interface BootOptions {
  readonly lease?: SocketLeaseMemory;
  readonly runs?: DaemonRunRepository;
  /** False when the service manager armed no watchdog, so it reports no interval. */
  readonly isWatchdogArmed?: boolean;
  readonly pid?: number;
}

/** One booted daemon process and the edges a test reaches it through. */
export interface Booted {
  readonly features: MemoryFeatures;
  readonly daemon: DaemonService;
  readonly lease: SocketLeaseMemory;
  readonly server: DaemonServerMemory;
  readonly notifier: HostServiceMemory;
  readonly signals: ShutdownSignalsMemory;
  start(): Promise<DaemonExitCode>;
}

export const START_MS = 1_760_000_000_000;
export const WATCHDOG_MS = 1000;
export const QUIESCE_DEADLINE_MS = 5000;
export const SHUTDOWN_DEADLINE_MS = 15_000;
/** The pid a booted daemon runs under unless a test names one. */
export const DEFAULT_PID = 4242;
/** How long before the start a test boots a previous run began, and its episode was opened. */
export const LEFT_OPEN_AGE_MS = 60_000;

export function absolutePathOf(raw: string): AbsolutePath {
  const parsed = parseAbsolutePath(raw);
  if (!parsed.ok) {
    throw new Error(`bad path in test: ${raw}`);
  }
  return parsed.value;
}

export const socketPath: AbsolutePath = absolutePathOf(SOCKET_PATH);

export function createHost(): Host {
  return { clock: createManualClock({ startMs: START_MS }), runs: createDaemonRunRepositoryMemory() };
}

/** One daemon process: a fresh world of features over the host's clock and run markers. */
export function bootDaemon(host: Host, options: BootOptions = {}): Booted {
  const lease = options.lease ?? createSocketLeaseMemory();
  const server = createDaemonServerMemory();
  let watchdogIntervalMs: number | undefined = WATCHDOG_MS;
  if (options.isWatchdogArmed === false) {
    watchdogIntervalMs = undefined;
  }
  const notifier = createHostServiceMemory({ isManaged: true, watchdogIntervalMs });
  const signals = createShutdownSignalsMemory();
  // Seats run in capped scopes, so a stop goes through systemd and a seat can go stuck.
  const features = createMemoryFeatures({
    clock: host.clock,
    isCapping: true,
    socketPath: SOCKET_PATH,
    daemonEdges: {
      lease,
      runs: options.runs ?? host.runs,
      notifier,
      signals,
      pid: options.pid ?? DEFAULT_PID,
    },
  });
  return {
    features,
    daemon: features.daemon,
    lease,
    server,
    notifier,
    signals,
    start: (): Promise<DaemonExitCode> => features.startDaemon(server),
  };
}

/** An episode a previous run left open on disk, as the booting daemon finds it. */
export function leaveOpenEpisode(booted: Booted, raw: string): EpisodeId {
  return booted.features.episodes.open({
    seat: seatNamed(raw),
    label: undefined,
    provider: "claude",
    pid: OPEN_EPISODE_PID,
    scope: undefined,
    startedAt: START_MS - LEFT_OPEN_AGE_MS,
    labels: {},
  });
}

/** systemd's stop of the seat's scope ends the process inside it. */
export function endByScopeStop(process: MemoryProcess): void {
  process.exit({ code: undefined, signal: "SIGTERM" });
}

/** Lets pending promise work run until the predicate holds. Nothing here waits on real time. */
export async function until(predicate: () => boolean): Promise<void> {
  for (let turn = 0; turn < MAX_UNTIL_TURNS; turn += 1) {
    if (predicate()) {
      return;
    }
    await Promise.resolve();
  }
  throw new Error("the condition never held");
}

export async function settle(): Promise<void> {
  for (let turn = 0; turn < SETTLE_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

/** What the service manager was told, in order. */
export function messagesOf(notifier: HostServiceMemory): readonly ManagerMessage[] {
  return notifier.told().map((told) => told.message);
}

export function heartbeatsIn(messages: readonly ManagerMessage[]): number {
  return messages.filter((message) => message === "heartbeat").length;
}

/**
 * Starts the daemon without waiting for it to exit, as a daemon runs beside the test that drives
 * it. A start that rejects stays an unhandled rejection, which fails the test as it always did.
 */
export function startInBackground(booted: Booted): void {
  booted.start().catch((failure: unknown) => {
    throw failure;
  });
}

/** One daemon process, started and run to ready, with the promise of its exit. */
export async function bootRunning(
  host: Host,
  options: BootOptions = {},
): Promise<{ readonly booted: Booted; readonly exit: Promise<DaemonExitCode> }> {
  const booted = bootDaemon(host, options);
  const exit = booted.start();
  await until(() => booted.daemon.state().kind === "ready");
  return { booted, exit };
}

/** One daemon process, started and run to ready. */
export async function bootReady(host: Host, options: BootOptions = {}): Promise<Booted> {
  const booted = bootDaemon(host, options);
  startInBackground(booted);
  await until(() => booted.daemon.state().kind === "ready");
  return booted;
}

/**
 * The start after a daemon that left no graceful mark finds an episode open, and this is how it
 * ends that episode.
 */
export async function nextStartEndsLeftOpenEpisode(
  host: Host,
  options: BootOptions = {},
): Promise<string | undefined> {
  const next = bootDaemon(host, options);
  const leftOpen = leaveOpenEpisode(next, "left-open-seat");
  startInBackground(next);
  await until(() => next.daemon.state().kind === "ready");
  return next.features.endOf(leftOpen);
}
