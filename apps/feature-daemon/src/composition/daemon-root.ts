import type { LeaseRefused } from "@seatd/host/socket-lease.port";
import { createHarnessProfilesFile } from "#adapters/host-files/harness-profiles-file.adapter.ts";
import type { ProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import type { DaemonExitCode, DaemonService } from "#features/daemon/daemon.service.ts";
import { ROOT_REFUSED_EXIT } from "#features/daemon/daemon.types.ts";
import {
  createDaemonLifecycle,
  type DaemonLifecycle,
} from "#features/daemon/daemon-lifecycle-blocks.service.ts";
import type { ShutdownSignals } from "#features/daemon/shutdown-signals.port.ts";
import type { InboxFolder } from "#features/messaging/inbox-folder.port.ts";
import type { InboxListener } from "#features/messaging/inbox-listener.port.ts";
import type { InboxRuntime } from "#features/messaging/inbox-runtime.service.ts";
import { createMessagingPump, type MessagingPump } from "#features/messaging/messaging-pump.service.ts";
import type { ScreenEngineFactory } from "#features/screen/screen-engine-factory.port.ts";
import type { SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { TerminalHolder } from "#features/seats/terminal-holder.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import {
  type Containment,
  type ContainmentParts,
  containmentOf,
  resolveContainmentHost,
} from "./containment.ts";
import {
  buildBase,
  createDaemonSlot,
  type DaemonSlot,
  isDaemonReady,
  type RootBase,
  type RootHost,
} from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { buildFleet, type FleetGraph } from "./daemon-fleet.ts";
import { buildGroups } from "./daemon-groups.ts";
import { buildInbox } from "./daemon-inbox.ts";
import { buildSeats, type SeatsGraph } from "./daemon-seats.ts";
import { type AttemptLimits, type DaemonExtensions, supervisionOf } from "./daemon-supervision.ts";
import { buildUsage } from "./daemon-usage.ts";
import { buildDaemon, buildServer, signalsOf } from "./daemon-wiring.ts";
import { deferStep, type UnfinishedSteps, unfinishedSteps } from "./disposal-steps.ts";
import type { ResumeDrained } from "./drained-seats.ts";
import {
  type LiveHarnesses,
  loadLiveHarnesses,
  logLoadedHarnessProfiles,
  reloadHarnessProfiles,
} from "./harness-profiles.ts";
import type { ModelSwitchSource } from "./model-switch-source.ts";
import { profilesCheckWithSwitches, reloadWithMaps, switchSourceFor } from "./model-switch-wiring.ts";
import { buildRecovery } from "./recovery-wiring.ts";

type LauncherFactory = () => SeatLauncher;
type HolderFactory = () => TerminalHolder;

function runOf(daemon: DaemonService, lifecycle: DaemonLifecycle): () => Promise<DaemonExitCode> {
  return (): Promise<DaemonExitCode> => {
    const exited = daemon.run();
    lifecycle.armAll();
    return exited;
  };
}

function withLiveHarnesses(config: DaemonConfig, harnesses: LiveHarnesses): DaemonConfig {
  return { ...config, harnesses: harnesses.catalog, trustSettings: harnesses.trustSettings };
}

function signalsWithReload(options: {
  readonly seatsGraph: SeatsGraph;
  readonly config: DaemonConfig;
  readonly harnesses: LiveHarnesses;
  readonly switches: ModelSwitchSource;
  readonly base: RootBase;
  readonly parts: DaemonRootParts;
  readonly stack: AsyncDisposableStack;
}): ShutdownSignals {
  const { config, harnesses, switches, base, parts, stack } = options;
  logLoadedHarnessProfiles(harnesses, { variable: config.harnessProfilesVariable, logger: base.logger });
  const signals = signalsOf(parts.signals, stack);
  signals.onReload((): Promise<void> => {
    options.seatsGraph.seats.isolation?.reload();
    return reloadWithMaps(() => reloadHarnessProfiles(harnesses, base.logger), switches, {
      logger: base.logger,
    });
  });
  return signals;
}

function inboxForRoot(options: {
  readonly config: DaemonConfig;
  readonly base: RootBase;
  readonly seatsGraph: SeatsGraph;
  readonly daemon: DaemonSlot;
  readonly fleet: FleetGraph;
  readonly parts: DaemonRootParts;
}): InboxRuntime {
  const { config, base, seatsGraph, daemon, fleet, parts } = options;
  return buildInbox({
    config,
    base,
    seatsGraph,
    daemon,
    transcripts: fleet.transcripts,
    bootId: parts.bootId,
    inboxListener: parts.inboxListener,
    inboxFolder: parts.inboxFolder,
  });
}

function daemonLifecycleOf(options: {
  readonly base: RootBase;
  readonly fleet: FleetGraph;
  readonly daemon: DaemonSlot;
  readonly inbox: InboxRuntime;
  readonly resumeDrained: ResumeDrained;
  readonly stack: AsyncDisposableStack;
}): DaemonLifecycle {
  const { base, fleet, daemon, inbox, resumeDrained, stack } = options;
  const pump: MessagingPump = createMessagingPump({
    messaging: fleet.messaging,
    clock: base.clock,
    logger: base.logger,
    isReady: (): boolean => isDaemonReady(daemon),
  });
  const lifecycle = createDaemonLifecycle([
    {
      name: "messaging-pump",
      arm: (): void => pump.arm(),
      settled: (): Promise<void> => pump.settled(),
      stop: (): void => pump.stop(),
    },
    {
      name: "turn-inbox",
      arm: (): void => inbox.arm(),
      settled: (): Promise<void> => inbox.settled(),
      stop: (): Promise<void> => inbox.stop(),
    },
    {
      name: "drained-recovery",
      settled: (): Promise<void> => resumeDrained.settled?.() ?? Promise.resolve(),
      stop: (): void => resumeDrained.stop?.(),
    },
  ]);
  deferStep(
    stack,
    "the daemon blocks (messaging pump, turn inbox)",
    (): Promise<void> => lifecycle.stopAll(),
  );
  return lifecycle;
}

/** The seats graph, its pipe seats' model switches the source's. */
function seatsForRoot(options: {
  readonly config: DaemonConfig;
  readonly base: RootBase;
  readonly containment: Containment;
  readonly parts: DaemonRootParts;
  readonly extensions: DaemonExtensions;
  readonly switches: ModelSwitchSource;
}): SeatsGraph {
  const { config, base, containment, parts, extensions, switches } = options;
  return buildSeats({
    config,
    base,
    containment,
    edges: parts,
    episodes: extensions.episodes,
    modelSwitches: switches,
  });
}

/** What a run ends with: the daemon's own code, or the code of a start refused on a root that is not its own. */
type RootExitCode = DaemonExitCode | typeof ROOT_REFUSED_EXIT;

/** What sits at the socket in these refusals stays there until a person acts, since the daemon never removes it. */
const NOT_OURS: ReadonlySet<LeaseRefused["reason"]> = new Set(["livePeer", "foreignOwner", "notASocket"]);

/**
 * The code a start refused its lease exits with, so the service manager starts it again only when that can help. A
 * lease another seatd holds is let go when that process ends, so it exits 1 and is tried again. A root whose socket is
 * not seatd's exits `ROOT_REFUSED_EXIT`, which seatd.service's RestartPreventExitStatus names; launchd has no such key
 * and starts a KeepAlive job again after any code but 0, so a daemon launchd runs exits 0 there, and its log says why.
 */
function refusedExitOf(
  refused: LeaseRefused,
  host: { readonly platform: RootHost["platform"]; readonly service: { readonly isManaged: boolean } },
): RootExitCode {
  if (!NOT_OURS.has(refused.reason)) {
    return 1;
  }
  if (host.platform === "darwin" && host.service.isManaged) {
    return 0;
  }
  return ROOT_REFUSED_EXIT;
}

function refusedRoot(stack: AsyncDisposableStack, exitCode: RootExitCode): DaemonRoot {
  return {
    run: (): Promise<RootExitCode> => Promise.resolve(exitCode),
    // A root that never built has no daemon, so no force deadline: its disposal is the few steps the build made.
    deadline: { isPassed: (): boolean => false, passed: new Promise<void>(() => undefined) },
    unfinished: (): UnfinishedSteps => unfinishedSteps(stack),
    [Symbol.asyncDispose]: (): Promise<void> => stack.disposeAsync(),
  };
}

async function buildRoot(
  loaded: DaemonConfig,
  harnesses: LiveHarnesses,
  options: { readonly parts: DaemonRootParts; readonly stack: AsyncDisposableStack },
): Promise<DaemonRoot> {
  const { parts, stack } = options;
  const config = withLiveHarnesses(loaded, harnesses);
  const { host, plan } = await resolveContainmentHost(config, parts);
  const built = await buildBase(config, { edges: { ...parts, host }, stack });
  if (!built.ok) {
    return refusedRoot(stack, refusedExitOf(built.error, host));
  }
  const base = built.value;
  const switches = switchSourceFor(loaded, harnesses, base.logger);
  const { extensions, ...supervision } = supervisionOf(base, { config, parts, stack });
  const containment = containmentOf(config, { ...base, parts, plan });
  const seatsGraph = seatsForRoot({ config, base, containment, parts, extensions, switches });
  const signals = signalsWithReload({ config, harnesses, switches, base, parts, stack, seatsGraph });
  const daemon: DaemonSlot = createDaemonSlot();
  const { transcriptHomeDir } = parts;
  const fleet = buildFleet({ ...supervision, config, base, seatsGraph, daemon, transcriptHomeDir, stack });
  const inbox = inboxForRoot({ config, base, seatsGraph, daemon, fleet, parts });
  const serverParts = buildServer(
    {
      base,
      seatsGraph,
      fleet,
      groups: buildGroups({ config, seats: seatsGraph.seats, containment: containment.groups }),
      usage: buildUsage({ seats: seatsGraph.seats, scopes: containment.usage }),
      daemon,
      extensionVerbs: extensions.verbs,
      config,
      harnessProfiles: profilesCheckWithSwitches(harnesses, switches),
      inboxOf: (name: SeatName): string | undefined => inbox.pathOf(name),
    },
    stack,
  );
  const resumeDrained = buildRecovery({ base, config, daemon, fleet, seatsGraph, signals }, stack);
  const lifecycle = daemonLifecycleOf({ base, fleet, daemon, inbox, resumeDrained, stack });
  const service = buildDaemon({
    config,
    base,
    seatsGraph,
    parts: serverParts,
    blocksSettled: (): Promise<void> => lifecycle.settledAll(),
    stopInbox: (): Promise<void> => inbox.stop(),
    signals,
    resumeDrained,
    userManager: containment.userManager,
    bootId: parts.bootId,
  });
  daemon.service = service;
  return rootOf(service, lifecycle, stack);
}

function rootOf(service: DaemonService, lifecycle: DaemonLifecycle, stack: AsyncDisposableStack): DaemonRoot {
  return {
    run: runOf(service, lifecycle),
    deadline: service.deadline,
    unfinished: (): UnfinishedSteps => unfinishedSteps(stack),
    // The deadline outlives the run, to bound the disposal. Once that is over, nothing is left for it to end.
    [Symbol.asyncDispose]: (): Promise<void> => stack.disposeAsync().finally(() => service.deadline.disarm()),
  };
}

interface DaemonRoot extends AsyncDisposable {
  run(): Promise<RootExitCode>;
  /**
   * The daemon's one force deadline, armed at the drain or at the exit and left armed through the disposal: whether
   * it has passed, and a promise that settles when it does.
   */
  readonly deadline: { isPassed(): boolean; readonly passed: Promise<void> };
  /** The disposal's steps that have not finished, which a disposal that outlasts the deadline names. */
  unfinished(): UnfinishedSteps;
}

interface DaemonRootParts extends ContainmentParts {
  readonly host: RootHost;
  readonly processObserver?: ProcessObserver | undefined;
  readonly bootId?: string;
  readonly clock?: Clock;
  readonly launcher?: LauncherFactory;
  readonly holder?: HolderFactory;
  readonly screenEngines?: ScreenEngineFactory;
  readonly storage?: "sqlite" | "memory";
  readonly signals?: ShutdownSignals;
  readonly logger?: Logger;
  readonly transcriptHomeDir?: string;
  readonly extensions?: DaemonExtensions;
  readonly taskSignalStallMs?: number;
  readonly attemptLimits?: AttemptLimits | undefined;
  readonly inboxListener?: InboxListener | undefined;
  readonly inboxFolder?: InboxFolder | undefined;
}

async function createDaemonRoot(config: DaemonConfig, parts: DaemonRootParts): Promise<DaemonRoot> {
  const harnesses = await loadLiveHarnesses({
    fixed: config.harnesses,
    trustSettings: config.trustSettings,
    file: createHarnessProfilesFile(config.harnessProfilesPath),
    envDenylist: config.seatLimits.envDenylist,
  });
  if (!harnesses.ok) {
    throw new Error(harnesses.error);
  }
  const stack = new AsyncDisposableStack();
  try {
    return await buildRoot(config, harnesses.value, { parts, stack });
  } catch (buildError) {
    await stack.disposeAsync();
    throw buildError;
  }
}

export type { DaemonExtensions } from "./daemon-supervision.ts";
export type { DaemonRoot, DaemonRootParts, RootExitCode };
export { createDaemonRoot, refusedExitOf };
