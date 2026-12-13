import { createHarnessProfilesFile } from "#adapters/host-files/harness-profiles-file.adapter.ts";
import type { ProcessObserver } from "#adapters/transcripts/process-observation.adapter.ts";
import type { DaemonExitCode, DaemonService } from "#features/daemon/daemon.service.ts";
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
import { type EpisodeExtensions, NO_EPISODE_EXTENSIONS } from "#features/seats/episode-extensions.port.ts";
import type { SeatLauncher } from "#features/seats/seat-launcher.port.ts";
import type { TerminalHolder } from "#features/seats/terminal-holder.port.ts";
import type { Clock } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import type { VerbExtensionFactory } from "#server/feature-ports.port.ts";
import { taskSignals } from "../extensions/task-signals/task-signals.service.ts";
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
import { buildUsage } from "./daemon-usage.ts";
import { buildDaemon, buildServer, signalsOf } from "./daemon-wiring.ts";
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

function compiledExtensions(base: RootBase): DaemonExtensions {
  return {
    verbs: [taskSignals(base.clock, base.ids)],
    episodes: NO_EPISODE_EXTENSIONS,
  };
}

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
  signals.onReload(
    (): Promise<void> =>
      reloadWithMaps(() => reloadHarnessProfiles(harnesses, base.logger), switches, {
        logger: base.logger,
      }),
  );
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
  stack.defer((): Promise<void> => lifecycle.stopAll());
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

function refusedRoot(stack: AsyncDisposableStack): DaemonRoot {
  return {
    run: (): Promise<DaemonExitCode> => Promise.resolve(1),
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
    return refusedRoot(stack);
  }
  const base = built.value;
  const switches = switchSourceFor(loaded, harnesses, base.logger);
  const signals = signalsWithReload({ config, harnesses, switches, base, parts, stack });
  const extensions = parts.extensions ?? compiledExtensions(base);
  const containment = containmentOf(config, { ...base, parts, plan });
  const seatsGraph = seatsForRoot({ config, base, containment, parts, extensions, switches });
  const daemon: DaemonSlot = createDaemonSlot();
  const fleet = buildFleet({
    config,
    base,
    seatsGraph,
    daemon,
    transcriptHomeDir: parts.transcriptHomeDir,
    stack,
  });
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
  daemon.service = buildDaemon({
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
  return {
    run: runOf(daemon.service, lifecycle),
    [Symbol.asyncDispose]: (): Promise<void> => stack.disposeAsync(),
  };
}

interface DaemonRoot extends AsyncDisposable {
  run(): Promise<DaemonExitCode>;
}

interface DaemonExtensions {
  readonly verbs: readonly VerbExtensionFactory[];
  readonly episodes: EpisodeExtensions;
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

export type { DaemonExtensions, DaemonRoot, DaemonRootParts };
export { createDaemonRoot };
