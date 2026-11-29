import { createHostServiceMemory } from "@seatd/host/host-service.memory";
import type { HostService } from "@seatd/host/host-service.port";
import { createSocketLeaseMemory } from "@seatd/host/socket-lease.memory";
import type { SocketLease } from "@seatd/host/socket-lease.port";
import { daemonSeatsOf, hostTokenOf } from "#composition/server-bridges.ts";
import {
  createDaemonService,
  type DaemonExitCode,
  type DaemonService,
} from "#features/daemon/daemon.service.ts";
import { createDaemonRunRepositoryMemory } from "#features/daemon/daemon-run.repository.memory.ts";
import type { DaemonRunRepository } from "#features/daemon/daemon-run.repository.ts";
import type { DaemonServer } from "#features/daemon/daemon-server.port.ts";
import { createShutdownSignalsMemory } from "#features/daemon/shutdown-signals.memory.ts";
import type { ShutdownSignals } from "#features/daemon/shutdown-signals.port.ts";
import { createUserManagerMemory } from "#features/daemon/user-manager.memory.ts";
import type { UserManager } from "#features/daemon/user-manager.port.ts";
import type { AbsolutePath } from "#kernel/absolute-path.ts";
import type { MemoryCore } from "./memory-core.memory.ts";
import type { MemoryDoubles } from "./memory-doubles.memory.ts";
import { absolutePathOf } from "./memory-names.memory.ts";

const DEFAULT_DAEMON_PID = 1000;
const DEFAULT_SOCKET_PATH = "/run/seatd/memory.sock";

/**
 * The world keeps no seat process log: the log feeds the transcript lookup, which the world keeps
 * as doubles that need no process to find a transcript from.
 */
const NO_SEAT_PROCESS_LOG = { adopted: (): void => undefined };

/**
 * The world keeps no declarations, so it has no seat a drain stopped to resume: the server's tests start
 * every seat they drive.
 */
function resumeNoDrainedSeat(): Promise<void> {
  return Promise.resolve();
}

/** The options of the memory world that reach the daemon. */
interface MemoryDaemonOptions {
  readonly edges: MemoryDaemonEdges | undefined;
  readonly socketPath: string | undefined;
}

function createDaemonEdges(given: MemoryDaemonEdges | undefined): MemoryDaemonEdges {
  if (given !== undefined) {
    return given;
  }
  return {
    lease: createSocketLeaseMemory(),
    runs: createDaemonRunRepositoryMemory(),
    notifier: createHostServiceMemory(),
    signals: createShutdownSignalsMemory(),
    pid: DEFAULT_DAEMON_PID,
  };
}

function serverOf(run: DaemonRunState): DaemonServer {
  if (run.server === undefined) {
    throw new Error("memory: the daemon reached its server before runDaemon gave it one");
  }
  return run.server;
}

/** The server the daemon sees: whichever one `runDaemon` or `startDaemon` hands over, once it has. */
function createServerBridge(run: DaemonRunState): DaemonServer {
  return {
    listen: (socketPath: AbsolutePath) => serverOf(run).listen(socketPath),
    refuseVerbs: () => serverOf(run).refuseVerbs(),
    inFlightSettled: () => serverOf(run).inFlightSettled(),
    verbsInFlight: () => serverOf(run).verbsInFlight(),
    closeAdmission: () => serverOf(run).closeAdmission(),
    close: () => serverOf(run).close(),
  };
}

/**
 * Where the daemon meets the machine outside the features: the socket lease, the run markers on
 * disk, systemd's notify socket, the process's signals, its pid, and the user manager. A test that boots a second
 * daemon after the first hands both the same lease and run markers, as one machine does.
 */
export interface MemoryDaemonEdges {
  readonly lease: SocketLease;
  readonly runs: DaemonRunRepository;
  readonly notifier: HostService;
  readonly signals: ShutdownSignals;
  readonly pid: number;
  /** The user manager the daemon asks at its stop. Absent, one that never stops. */
  readonly userManager?: UserManager;
}

/** The daemon's run: the server it was given to run over, and the run itself once it has started. */
export interface DaemonRunState {
  server: DaemonServer | undefined;
  running: Promise<DaemonExitCode> | undefined;
}

/** The daemon service, and the state its run is kept in. */
export interface MemoryDaemon {
  readonly daemon: DaemonService;
  readonly run: DaemonRunState;
}

export function createMemoryDaemon(
  doubles: MemoryDoubles,
  core: MemoryCore,
  options: MemoryDaemonOptions,
): MemoryDaemon {
  const run: DaemonRunState = { server: undefined, running: undefined };
  const edges = createDaemonEdges(options.edges);
  const daemon = createDaemonService({
    lease: edges.lease,
    server: createServerBridge(run),
    runs: edges.runs,
    ...daemonSeatsOf({
      seats: core.seats,
      seatProcesses: NO_SEAT_PROCESS_LOG,
      resumeDrained: resumeNoDrainedSeat,
    }),
    userManager: edges.userManager ?? createUserManagerMemory(),
    hostToken: hostTokenOf(core.access),
    notifier: edges.notifier,
    signals: edges.signals,
    clock: doubles.clock,
    logger: doubles.logger,
    config: { socketPath: absolutePathOf(options.socketPath ?? DEFAULT_SOCKET_PATH), pid: edges.pid },
  });
  return { daemon, run };
}
