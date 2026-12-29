import type { ManualClock } from "@seatd/host/manual-clock.memory";
import { seatOf } from "@seatd/protocol/seatd-environment";
import type { DaemonExitCode, DaemonService } from "#features/daemon/daemon.service.ts";
import type { DaemonServer } from "#features/daemon/daemon-server.port.ts";
import type { SpawnedSeat } from "#features/seats/seat.service.ts";
import type { MemoryProcess } from "#features/seats/seat-launcher.memory.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { LabelMap } from "#kernel/label-map.ts";
import type { ClientPrincipal, Principal } from "#kernel/principal.ts";
import type { SeatGroup } from "#kernel/seat-group.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { MemoryCore } from "./memory-core.memory.ts";
import type { DaemonRunState } from "./memory-daemon.memory.ts";
import type { MemoryDoubles } from "./memory-doubles.memory.ts";
import type { MemoryLauncher } from "./memory-launcher.memory.ts";
import { roleNameOf, seatNameOf } from "./memory-names.memory.ts";

/** How many turns `runDaemon` lets the daemon take on its way to ready. */
const READY_TURN_LIMIT = 50;
/** How many turns `drive` lets a pending call take before it gives up turning the clock. */
const DRIVE_TURN_LIMIT = 2000;
/** How far `drive` turns the clock between turns. */
const DRIVE_STEP_MS = 20;
/** How many queued microtasks' worth of turns `flushMicrotasks` waits. */
const MICROTASK_TURNS = 20;

/** The seat that was spawned, and the process the launcher started for it. */
interface MemorySpawn {
  readonly spawned: SpawnedSeat;
  readonly process: MemoryProcess;
}

/** What the driving functions are made of. */
interface MemoryDrivingParts {
  readonly doubles: MemoryDoubles;
  readonly core: MemoryCore;
  readonly daemon: DaemonService;
  readonly run: DaemonRunState;
}

/** Lets every queued microtask run. */
async function flushMicrotasks(): Promise<void> {
  for (let turn = 0; turn < MICROTASK_TURNS; turn += 1) {
    await Promise.resolve();
  }
}

/** The labels the spawn's parse makes: the episode label is mapped into them, as protocol 1's field is. */
function spawnLabels(spawnOptions: MemorySpawnOptions | undefined): LabelMap {
  const labels: LabelMap = { ...spawnOptions?.labels };
  if (spawnOptions?.episodeLabel === undefined) {
    return labels;
  }
  return { ...labels, episodeLabel: spawnOptions.episodeLabel };
}

function processOf(launcher: MemoryLauncher, seat: SeatName): MemoryProcess {
  const found = launcher.processes.findLast((candidate) => seatOf(candidate.spec.env) === seat);
  if (found === undefined) {
    throw new Error(`memory: no process was started for ${seat}`);
  }
  return found;
}

async function spawnSeatOf(
  parts: MemoryDrivingParts,
  raw: string,
  spawnOptions: MemorySpawnOptions | undefined,
): Promise<MemorySpawn> {
  const seat = seatNameOf(raw);
  const spawned = await parts.core.seats.spawn({
    seat,
    provider: spawnOptions?.provider ?? "claude",
    workDir: undefined,
    episodeLabel: spawnOptions?.episodeLabel,
    extraArgs: [],
    env: {},
    model: undefined,
    labels: spawnLabels(spawnOptions),
    requester: spawnOptions?.requester ?? { kind: "host" },
    group: spawnOptions?.group,
  });
  if (!spawned.ok) {
    throw new Error(`memory: the spawn of ${raw} was refused: ${spawned.error.kind}`);
  }
  const process = parts.doubles.launcher.processes.find((candidate) => candidate.pid === spawned.value.pid);
  if (process === undefined) {
    throw new Error(`memory: the spawn of ${raw} started no process`);
  }
  return { spawned: spawned.value, process };
}

/** The client's token, publishing every client's first if this run has not yet, as boot does. */
function publishedTokenOf(parts: MemoryDrivingParts, client: ClientPrincipal): string {
  const { clientTokens } = parts.doubles;
  const stored = clientTokens.stored(client);
  if (stored !== undefined) {
    return stored;
  }
  const published = parts.core.access.publishClientTokens();
  const token = clientTokens.stored(client);
  if (!published.ok || token === undefined) {
    throw new Error("memory: the client token could not be published");
  }
  return token;
}

function endOf(parts: MemoryDrivingParts, episode: EpisodeId | undefined): string | undefined {
  if (episode === undefined) {
    return undefined;
  }
  return parts.doubles.episodes.get(episode)?.terminal?.reason;
}

async function runDaemonOver(parts: MemoryDrivingParts, given: DaemonServer): Promise<void> {
  const { daemon, run } = parts;
  run.server = given;
  void daemon.run().catch(reportError);
  for (let turn = 0; turn < READY_TURN_LIMIT && daemon.state().kind !== "ready"; turn += 1) {
    await flushMicrotasks();
  }
  if (daemon.state().kind !== "ready") {
    throw new Error(`memory: the daemon stopped at ${daemon.state().kind} on its way to ready`);
  }
}

function startDaemonOver(parts: MemoryDrivingParts, given: DaemonServer): Promise<DaemonExitCode> {
  parts.run.server = given;
  return parts.daemon.run();
}

async function driveClock<T>(clock: ManualClock, pending: Promise<T>): Promise<T> {
  const progress: { isDone: boolean } = { isDone: false };
  const watched = pending.finally(() => {
    progress.isDone = true;
  });
  for (let turn = 0; turn < DRIVE_TURN_LIMIT && !progress.isDone; turn += 1) {
    await flushMicrotasks();
    if (!progress.isDone) {
      clock.advance(DRIVE_STEP_MS);
    }
  }
  return watched;
}

/** What a test may say about the seat it spawns. */
export interface MemorySpawnOptions {
  readonly episodeLabel?: string;
  readonly provider?: string;
  readonly labels?: LabelMap;
  readonly group?: SeatGroup;
  /** Who asks for the seat; absent, the host. */
  readonly requester?: Principal;
}

/** Driving the world: spawning seats, reading tokens, booting the daemon, and turning the clock. */
export interface MemoryDriving {
  /** Spawns a seat, as the host unless told otherwise, through the real seat service, and hands back its process. */
  spawnSeat(raw: string, options?: MemorySpawnOptions): Promise<MemorySpawn>;
  /** The newest process started under the seat's name. */
  processOf(seat: SeatName): MemoryProcess;
  /** The host token, published once with every role's through access, as the daemon's boot does. */
  hostToken(): string;
  /** A configured role's token, published once with the host's through access, as the boot does. */
  roleToken(role: string): string;
  /** Delivers an invalidation to the watchers, as the root's delivery post does for a reissue. */
  deliverRevoked(revoked: readonly Principal[]): void;
  /** How the episode ended, or undefined while it is open. */
  endOf(episode: EpisodeId | undefined): string | undefined;
  /** Boots the daemon over `server`, through to ready. */
  runDaemon(server: DaemonServer): Promise<void>;
  /** Starts the daemon over `server` and hands back its exit code, as `main.ts` awaits it. */
  startDaemon(server: DaemonServer): Promise<DaemonExitCode>;
  /** Runs `pending` to its end, turning the clock as the services' polls need. */
  drive<T>(pending: Promise<T>): Promise<T>;
}

export function createMemoryDriving(parts: MemoryDrivingParts): MemoryDriving {
  return {
    spawnSeat: (raw: string, spawnOptions?: MemorySpawnOptions) => spawnSeatOf(parts, raw, spawnOptions),
    processOf: (seat: SeatName) => processOf(parts.doubles.launcher, seat),
    hostToken: () => publishedTokenOf(parts, { kind: "host" }),
    roleToken: (raw: string) => publishedTokenOf(parts, { kind: "role", role: roleNameOf(raw) }),
    deliverRevoked: parts.core.revocation.deliver,
    endOf: (episode: EpisodeId | undefined) => endOf(parts, episode),
    runDaemon: (given: DaemonServer) => runDaemonOver(parts, given),
    startDaemon: (given: DaemonServer) => startDaemonOver(parts, given),
    drive: <T>(pending: Promise<T>) => driveClock(parts.doubles.clock, pending),
  };
}
