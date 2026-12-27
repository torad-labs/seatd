import { darwinPeerInspector } from "@seatd/host/darwin/socket-peer.adapter";
import { linuxPeerInspector } from "@seatd/host/linux/socket-peer.adapter";
import type { HeldLease, LeaseRefused, SocketLease } from "@seatd/host/socket-lease.port";
import type { DaemonBuilds } from "@seatd/protocol/verb-builds";
import { sealSocketFile } from "#adapters/host-files/socket-file.adapter.ts";
import { createProcessSignalsAdapter } from "#adapters/process-signals/process-signals.adapter.ts";
import { createUnixSocketListener } from "#adapters/unix-socket/socket-listener.adapter.ts";
import { createDaemonService, type DaemonService } from "#features/daemon/daemon.service.ts";
import type { DaemonServer } from "#features/daemon/daemon-server.port.ts";
import type { ShutdownSignals } from "#features/daemon/shutdown-signals.port.ts";
import type { UserManager } from "#features/daemon/user-manager.port.ts";
import type { GroupsService } from "#features/groups/groups.service.ts";
import type { HarnessProfilesCheck } from "#features/harnesses/harness-profiles-check.port.ts";
import type { SeatRenaming } from "#features/names/seat-renaming.port.ts";
import { watchSessionNames } from "#features/names/session-names.service.ts";
import {
  createFirstLaunchBypass,
  type FirstLaunchBypass,
} from "#features/seats/first-launch-bypass.service.ts";
import type { AdoptedSeat } from "#features/seats/seat-adoption.service.ts";
import type { SeatUsageService } from "#features/usage/seat-usage.service.ts";
import { type AbsolutePath, parseAbsolutePath } from "#kernel/absolute-path.ts";
import type { Result } from "#kernel/result.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { createServer } from "#server/daemon-server.service.ts";
import type { VerbExtensionFactory } from "#server/feature-ports.port.ts";
import { clashingExtensionVerbs } from "#server/verb-extensions.policy.ts";
import { buildActivityHistory } from "./daemon-activity-history.ts";
import type { DaemonSlot, RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import type { FleetGraph } from "./daemon-fleet.ts";
import type { SeatsGraph } from "./daemon-seats.ts";
import { adoptStep, deferStep } from "./disposal-steps.ts";
import type { ResumeDrained } from "./drained-seats.ts";
import { launchControlOf } from "./launch-control.ts";
import { DAEMON_BUILD } from "./own-build.ts";
import { finishRecordedDone } from "./seat-done.ts";
import { createSeatRenames } from "./seat-renames.ts";
import { serverAwaitingBlocks } from "./server-awaiting-blocks.ts";
import { daemonSeatsOf, featurePortsOf, hostTokenOf } from "./server-bridges.ts";
import { workspaceServiceOf } from "./workspaces.ts";

/**
 * The lifecycle closes the server and releases the lease on a graceful stop. On the crash path
 * it deliberately exits without either, leaving both to the process's death. Disposal is the
 * in-process equivalent of that death, so the root releases whatever the lifecycle left held; the
 * release is idempotent, and the stack runs it close-first.
 */
function createHeldLease(inner: SocketLease, stack: AsyncDisposableStack): SocketLease {
  let heldLease: HeldLease | undefined;
  deferStep(stack, "the held lease", async (): Promise<void> => {
    await heldLease?.[Symbol.asyncDispose]();
  });
  return {
    acquire: async (socketPath: AbsolutePath): Promise<Result<HeldLease, LeaseRefused>> => {
      const acquired = await inner.acquire(socketPath);
      if (acquired.ok) {
        heldLease = acquired.value;
      }
      return acquired;
    },
  };
}

/** This boot's identity, which tells a reboot from a crash; without it the daemon says so and goes on. */
function bootIdOf(base: RootBase): string | undefined {
  const bootId = base.host.machine.bootId();
  if (bootId === undefined) {
    base.logger.warn("the host boot identity could not be read; reboot recovery uses shutdown markers only");
  }
  return bootId;
}

/**
 * Seat renames, and the watch that renames a seat after the name a person gives its session
 * (33-session-names.md sections 4 and 5), which ends with the stack.
 */
function seatRenamesOf(deps: ServerWiringDeps, stack: AsyncDisposableStack): SeatRenaming {
  const { base, seatsGraph, fleet } = deps;
  const names = createSeatRenames({
    renamed: fleet.renamed,
    seats: seatsGraph.seats,
    declarations: base.storage.declarations,
    workspaces: base.storage.workspaces,
    sessions: fleet.seatSessions,
    logger: base.logger,
    nameMaxBytes: deps.config.seatLimits.nameMaxBytes,
    now: (): number => base.clock.now(),
  });
  if (fleet.seatSessions !== undefined) {
    adoptStep(
      stack,
      "the session-name watch",
      watchSessionNames({
        sessions: fleet.seatSessions,
        renaming: names,
        clock: base.clock,
        logger: base.logger,
      }),
    );
  }
  return names;
}

function bypassFor(deps: ServerWiringDeps): FirstLaunchBypass {
  const { base, config } = deps;
  return createFirstLaunchBypass({
    clock: base.clock,
    logger: base.logger,
    profileOf: (
      provider: string,
      args: readonly string[],
    ):
      | { readonly declaredSession: string | undefined; readonly bypassArgs: readonly string[] | undefined }
      | undefined => {
      const executable = parseAbsolutePath(provider);
      if (!executable.ok) {
        return undefined;
      }
      const profile = config.harnesses.profileOfLaunch({ executable: executable.value, isShell: false });
      if (profile === undefined) {
        return undefined;
      }
      return {
        declaredSession: profile.sessions.declaredSession(args),
        bypassArgs: profile.bypassArgs,
      };
    },
  });
}

function serverFeaturesOf(
  deps: ServerWiringDeps,
  stack: AsyncDisposableStack,
): ReturnType<typeof featurePortsOf> {
  const { base, seatsGraph, fleet } = deps;
  return featurePortsOf({
    names: seatRenamesOf(deps, stack),
    harnesses: deps.config.harnesses,
    workspaces: workspaceServiceOf({
      repository: base.storage.workspaces,
      ids: base.ids,
      seats: seatsGraph.seats,
      declarations: fleet.declarations,
    }),
    access: base.access,
    revocation: base.revocation,
    journal: base.storage.journal,
    seatsGraph,
    fleet,
    groups: deps.groups,
    usage: deps.usage,
    activityHistory: buildActivityHistory(
      {
        recorder: fleet.activityRecorder,
        seats: seatsGraph.seats,
        status: fleet.status,
        base,
        daemon: deps.daemon,
      },
      stack,
    ),
    daemon: deps.daemon,
    clock: base.clock,
    machine: base.host.machine,
    firstLaunchBypass: bypassFor(deps),
    harnessProfiles: deps.harnessProfiles,
    extensionVerbs: deps.extensionVerbs,
    cancelRecovery: (seat: SeatName): void => base.storage.recovery.cancel(seat),
    inboxOf: (name: SeatName): string | undefined => deps.inboxOf(name),
    turnInbox: base.storage.turnInbox,
    builds: (): DaemonBuilds => ({ daemon: DAEMON_BUILD, holder: base.holding?.holderBuild }),
    done: {
      results: base.storage.results,
      deliveries: base.storage.deliveries,
      turnInbox: base.storage.turnInbox,
      episodes: base.storage.episodes,
      journal: base.storage.journal,
      logger: base.logger,
    },
  });
}

/**
 * The signals a caller hands in, or the process's own. The daemon lifecycle registers one fatal handler,
 * and a crash is its answer to any uncaught error; the root registers the reload.
 */
export function signalsOf(given: ShutdownSignals | undefined, stack: AsyncDisposableStack): ShutdownSignals {
  if (given !== undefined) {
    return given;
  }
  return adoptStep(stack, "the process signal handlers", createProcessSignalsAdapter());
}

/** What the server is built from. */
export interface ServerWiringDeps {
  readonly programs?: {
    wrap(wire: Bun.SocketHandler<undefined>): Bun.SocketHandler<undefined>;
    prepare(): Promise<Disposable & { start(): Disposable }>;
  } | undefined;
  /** The live harness profiles, and the longest name a new seat may have under the root (its inbox socket). */
  readonly config: Pick<DaemonConfig, "harnesses" | "seatLimits">;
  readonly base: RootBase;
  readonly seatsGraph: SeatsGraph;
  readonly fleet: FleetGraph;
  readonly groups: GroupsService;
  readonly usage: SeatUsageService;
  readonly daemon: DaemonSlot;
  /** The extensions the daemon runs, built with the blocks over the feature services. */
  readonly extensionVerbs: readonly VerbExtensionFactory[];
  /** The daemon's verdict on its profiles file, which `harnessProfilesCheck` answers. */
  readonly harnessProfiles: HarnessProfilesCheck;
  /** Where a seat's turn-inbox socket is, for `list` and `seatInfo`. */
  inboxOf(name: SeatName): string | undefined;
}

/** The server, and the lease whose release disposal makes sure of. */
export interface ServerParts {
  readonly server: DaemonServer;
  readonly lease: SocketLease;
}

/** What the daemon service is built from, beside the config and the base. */
export interface DaemonWiringDeps {
  readonly config: DaemonConfig;
  readonly base: RootBase;
  readonly seatsGraph: SeatsGraph;
  readonly parts: ServerParts;
  /** Settles when the background blocks' work in flight has: the quiesce and the shutdown's close wait on it. */
  blocksSettled(): Promise<void>;
  stopInbox(): Promise<void>;
  readonly signals: ShutdownSignals;
  /** Resumes the seats the previous run's stop ended, once the daemon serves. */
  readonly resumeDrained: ResumeDrained;
  /** The user manager the daemon asks at its stop, as composition/containment.ts chose it. */
  readonly userManager: UserManager;
  readonly bootId: string | undefined;
}

/**
 * The server's ports name the daemon's quiesce, and the daemon's ports name the server. The server is
 * built first with the daemon reached through a slot, so neither side's factory changes and the loop
 * closes in the root, once. Disposal closes the server first, then releases the lease. The extensions
 * this daemon runs (17-evaluation-layer.md section 6) are built with the ports, and must add verbs the
 * daemon does not already serve: one that names a core verb, or a verb another names, stops the daemon
 * before it serves.
 */
export function buildServer(deps: ServerWiringDeps, stack: AsyncDisposableStack): ServerParts {
  const { base } = deps;
  const features = serverFeaturesOf(deps, stack);
  const clashing = clashingExtensionVerbs(features.extensions);
  if (clashing.length > 0) {
    throw new Error(`the configured extensions name verbs the daemon already serves: ${clashing.join(", ")}`);
  }
  const { platform, facts } = base.host;
  const inspect = { linux: linuxPeerInspector, darwin: darwinPeerInspector }[platform](facts);
  const server = createServer({
    listener: createUnixSocketListener({ seal: sealSocketFile, inspect, wrap: deps.programs?.wrap }),
    features: {
      ...features,
      extensions: deps.programs
        ? [...features.extensions, { capabilities: ["program-control-v1"], verbs: new Map() }]
        : features.extensions,
      launchControl: launchControlOf(base),
    },
    clock: base.clock,
    logger: base.logger,
  });
  const lease = createHeldLease(base.host.lease, stack);
  const runtime = new DisposableStack();
  let prepared: { start(): Disposable } | undefined;
  deferStep(stack, "the program host", async (): Promise<void> => runtime.dispose());
  deferStep(stack, "the server", async (): Promise<void> => {
    await server.close();
  });
  return {
    lease,
    server: {
      ...server,
      async listen(path: AbsolutePath) {
        const bound = await server.listen(path);
        if (bound.ok && deps.programs) {
          try {
            prepared = runtime.use(await deps.programs.prepare());
          } catch (error) {
            await server.close();
            return { ok: false as const, error: { reason: String(error) } };
          }
        }
        return bound;
      },
      startPrograms(): void {
        if (prepared) {
          runtime.use(prepared.start());
        }
      },
      refuseVerbs(): void {
        runtime.dispose();
        server.refuseVerbs();
      },
      closeAdmission(): void {
        runtime.dispose();
        for (const extension of features.extensions) {
          extension.shutdown?.();
        }
        server.closeAdmission();
      },
    },
  };
}

/** The daemon service, over the server and the lease, and the signals that stop it. */
export function buildDaemon(deps: DaemonWiringDeps): DaemonService {
  const { config, base, seatsGraph, parts, signals } = deps;
  return createDaemonService({
    lease: parts.lease,
    server: serverAwaitingBlocks(parts.server, {
      settled: (): Promise<void> => deps.blocksSettled(),
      stopInbox: (): Promise<void> => deps.stopInbox(),
      logger: base.logger,
    }),
    runs: base.storage.runs,
    ...daemonSeatsOf({
      seats: seatsGraph.seats,
      seatProcesses: base.seatProcesses,
      resumeDrained: deps.resumeDrained,
      finishDone: (adopted: readonly AdoptedSeat[]): void =>
        finishRecordedDone(
          { results: base.storage.results, logger: base.logger },
          { seats: seatsGraph.seats, adopted },
        ),
    }),
    userManager: deps.userManager,
    hostToken: hostTokenOf(base.access),
    notifier: base.host.service,
    signals,
    clock: base.clock,
    logger: base.logger,
    config: {
      socketPath: config.socketPath,
      pid: config.pid,
      bootId: deps.bootId ?? bootIdOf(base),
    },
  });
}
