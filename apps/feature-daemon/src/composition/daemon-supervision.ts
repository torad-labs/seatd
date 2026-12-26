import {
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
} from "@seatd/protocol/managed-pipes";
import { prepareAttemptFile, sealDatabaseFile } from "#adapters/host-files/database-files.adapter.ts";
import { createExecutableLookup } from "#adapters/host-files/executable-lookup.adapter.ts";
import { managedFiles, ownerToken } from "#adapters/host-files/managed-pipe.adapter.ts";
import { openAttemptStore } from "#adapters/sqlite/attempt-leases.sqlite.ts";
import { openFleetStore } from "#adapters/sqlite/fleet.sqlite.ts";
import { TerminalTurns } from "#adapters/transcripts/terminal-turn.adapter.ts";
import { exchangeAction } from "#adapters/unix-socket/managed-action.adapter.ts";
import { createRecoveryRetry } from "#features/daemon/recovery-retry.service.ts";
import { failureKindOf, stampMessage } from "#features/messaging/delivery.policy.ts";
import type { ManagedMessage } from "#features/messaging/messaging-verbs.handler.ts";
import { sizeRefusalOf, unknownMessageFailure } from "#features/messaging/messaging-verbs.handler.ts";
import { type EpisodeExtensions, NO_EPISODE_EXTENSIONS } from "#features/seats/episode-extensions.port.ts";
import { judgeProvider } from "#features/seats/provider-trust.policy.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { FeatureServices, VerbExtensionFactory } from "#server/feature-ports.port.ts";
import type { VerbExtension } from "#server/verb-extension.port.ts";
import { memoryAttemptStore } from "../extensions/attempt-leases/attempt-lease-store.memory.ts";
import type { AttemptLeaseStore } from "../extensions/attempt-leases/attempt-lease-store.port.ts";
import { createAttemptLeases } from "../extensions/attempt-leases/attempt-leases.service.ts";
import { fleetExtension } from "../extensions/fleet/fleet.service.ts";
import { fleetCurrentExtension } from "../extensions/fleet/fleet-current.service.ts";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import type { ManagedIo, Registration } from "../extensions/fleet/managed.port.ts";
import { createManaged, type ManagedService } from "../extensions/fleet/managed.service.ts";
import type { TaskStore } from "../extensions/fleet/task-store.port.ts";
import { createMessageWithdrawal } from "../extensions/message-withdrawal/message-withdrawal.service.ts";
import { createProcessEvents } from "../extensions/process-events/process-events.service.ts";
import { createTaskSignals } from "../extensions/task-signals/task-signals.service.ts";
import type { Containment } from "./containment.ts";
import { type DaemonSlot, isDaemonReady, type RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { adoptStep } from "./disposal-steps.ts";
import { comebackFacts } from "./managed-comeback.ts";

interface DaemonExtensions {
  readonly verbs: readonly VerbExtensionFactory[];
  readonly episodes: EpisodeExtensions;
}

interface AttemptLimits {
  readonly maxEvents?: number;
  readonly maxEnvironments?: number;
  readonly maxStreams?: number;
}

type OwnExtensions = Record<"signals" | "management" | "managed" | "current", VerbExtensionFactory>;

function compiledExtensions(
  base: RootBase,
  { signals, management, managed, current }: OwnExtensions,
  options: SupervisionOptions,
): DaemonExtensions {
  const { config, parts, stack } = options;
  const attempts = ({ seats, seatChanges }: FeatureServices): VerbExtension =>
    adoptStep(
      stack,
      "the attempt leases",
      createAttemptLeases({
        clock: base.clock,
        ids: base.ids,
        seats,
        seatChanges,
        ...parts.attemptLimits,
        fingerprint: (id: string) => Bun.SHA256.hash(id, "hex"),
        store(): AttemptLeaseStore {
          if (config.databasePath === ":memory:" || parts.storage === "memory") {
            return memoryAttemptStore();
          }
          const path = `${config.rootDir}/attempt-leases.sqlite`;
          return openAttemptStore(path, prepareAttemptFile(path));
        },
      }),
    );
  const processes = (): VerbExtension =>
    createProcessEvents({
      clock: base.clock,
      ids: base.ids,
      open: () =>
        base.host.processEvents?.((reason) =>
          base.logger.warn("process events were lost, and what runs was read again", { reason }),
        ),
    });
  // No verbs of their own: `managed` reads them. The hello's list grows only at its end, so they are not among managed's.
  const managedLaunches = (): VerbExtension => ({
    capabilities: [MANAGED_LAUNCH_GROUP_CAPABILITY, MANAGED_LAUNCH_RESTORE_CAPABILITY],
    verbs: new Map(),
  });
  const withdrawal = (features: FeatureServices): VerbExtension =>
    createMessageWithdrawal({ features, unknownMessage: unknownMessageFailure });
  return {
    verbs: [signals, management, attempts, managed, processes, managedLaunches, current, withdrawal],
    episodes: NO_EPISODE_EXTENSIONS,
  };
}

interface SupervisionOptions {
  readonly containment: Pick<Containment, "membership" | "scopes" | "userManager">;
  /** Read once the daemon exists: a lost session is started again only while it serves. */
  readonly daemon: DaemonSlot;
  readonly config: DaemonConfig;
  readonly parts: {
    readonly storage?: "memory" | "sqlite";
    readonly bootId?: string;
    readonly extensions?: DaemonExtensions;
    readonly taskSignalStallMs?: number;
    readonly attemptLimits?: AttemptLimits | undefined;
  };
  readonly stack: AsyncDisposableStack;
}

function ledgerOf(options: SupervisionOptions): {
  readonly hasLedger: boolean;
  store(shouldCreate: boolean): TaskStore | undefined;
} {
  const {
    config: { databasePath: database },
    parts,
    stack,
  } = options;
  const isMemory = database === ":memory:" || parts.storage === "memory";
  let path = ":memory:";
  if (!isMemory) {
    path = `${database}.fleet`;
  }
  let hasLedger = !isMemory && Bun.file(path).size > 0;
  let opened: TaskStore | undefined;
  function store(shouldCreate: boolean): TaskStore | undefined {
    if (!(shouldCreate || hasLedger)) {
      return undefined;
    }
    if (opened === undefined) {
      if (!isMemory) {
        sealDatabaseFile(path);
      }
      opened = adoptStep(stack, "the fleet task store", openFleetStore(path));
      hasLedger = true;
    }
    return opened;
  }
  return { hasLedger, store };
}

function profileAdapter(config: DaemonConfig, program: string): string {
  const settings = config.trustSettings;
  if (settings.execPolicy !== "profiles") {
    return program;
  }
  const verdict = judgeProvider(program, { settings, files: createExecutableLookup() });
  if (verdict.kind !== "trusted") {
    throw new Error("adapter provider not permitted");
  }
  // Pin the judged executable; no second PATH lookup in the launcher.
  return verdict.executable;
}

function managedBridge(
  base: RootBase,
  options: SupervisionOptions,
  bindings: {
    observer: ReturnType<typeof createFleetObserver>;
    now(): number;
    store: ReturnType<typeof ledgerOf>["store"];
  },
): {
  managedOf(features: FeatureServices): ManagedService;
  recoverManaged(): Promise<void>;
  readonly managed: Pick<ManagedService, "message" | "stopped">;
} {
  const { observer, now, store } = bindings;
  const terminalTurns = new TerminalTurns();
  let managed: ManagedService | undefined;
  function managedOf(features: FeatureServices): ManagedService {
    const { rootDir: root, seatEnv: env } = options.config;
    managed ??= createManaged({
      features,
      sizeRefusalOf,
      failureKindOf,
      store,
      episodes: base.storage.episodes,
      now,
      note: (kind: string, id: string): void => observer.feed.note({ kind, id, at: now() }),
      io: {
        ...managedFiles({
          root,
          env,
          resolveAdapter: (program: string) => profileAdapter(options.config, program),
          profileAdapter: (executable: string) =>
            options.config.harnesses.profileOfLaunch({ executable, isShell: false })?.pipeAdapter,
        }),
        terminalRules: (executable: string) =>
          options.config.harnesses.profileOfLaunch({ executable, isShell: false })?.terminalTurn,
        terminalTurn: (path: string, query: Parameters<ManagedIo["terminalTurn"]>[1]) =>
          terminalTurns.read(path, query),
        dispatchId: (work: string) => Bun.SHA256.hash(work, "hex"),
        env,
        ...comebackFacts(base, options),
        retrying: (attempt: () => Promise<boolean>) =>
          createRecoveryRetry({
            clock: base.clock,
            logger: base.logger,
            isReady: (): boolean => isDaemonReady(options.daemon),
            attempt,
          }),
        logger: base.logger,
        ids: base.ids,
        facts: base.processFacts,
        scopes: options.containment.scopes,
        membership: options.containment.membership,
        exchange: (record: Registration, request: Parameters<ManagedIo["exchange"]>[1]) =>
          exchangeAction(record.receipt.directory, {
            token: ownerToken(record.receipt.directory),
            ...request,
          }),
      },
    });
    return managed;
  }
  return {
    managedOf,
    recoverManaged: () => managed?.recover() ?? Promise.resolve(),
    managed: {
      message: (input: ManagedMessage) => managed?.message(input),
      stopped: (stop: Parameters<ManagedService["stopped"]>[0]) => managed?.stopped(stop),
    },
  };
}

export type { AttemptLimits, DaemonExtensions };
export function supervisionOf(
  base: RootBase,
  options: SupervisionOptions,
): {
  readonly observer: ReturnType<typeof createFleetObserver>;
  recoverManaged(): Promise<void>;
  readonly managed: Pick<ManagedService, "message" | "stopped">;
  readonly onActivityReading: ReturnType<typeof createTaskSignals>["sink"]["onActivityReading"];
  readonly extensions: DaemonExtensions;
} {
  const now = (): number => base.clock.now();
  const { hasLedger, store } = ledgerOf(options);
  // Only holder takeover can put a pre-existing open episode back in the live registry.
  // Pipe adoption always opens another episode, even for the very same process.
  const { episodes } = base.storage;
  const openAtStart = new Set<EpisodeId>();
  if (hasLedger && base.holding !== undefined) {
    for (const episode of episodes.listOpen()) {
      openAtStart.add(episode.id);
    }
  }
  const { sink, extension } = createTaskSignals(base.clock, base.ids, {
    stallThresholdMs: options.parts.taskSignalStallMs,
  });
  const observer = createFleetObserver(base.ids.uuid(), {
    now,
    ledger: () => store(false),
    onPrompts: sink.onPromptCounts,
  });
  const { managedOf, recoverManaged, managed } = managedBridge(base, options, {
    observer,
    now,
    store,
  });
  return {
    recoverManaged,
    managed,
    observer,
    onActivityReading: sink.onActivityReading,
    extensions:
      options.parts.extensions ??
      compiledExtensions(
        base,
        {
          signals: extension,
          managed: (features: FeatureServices): VerbExtension => managedOf(features).extension,
          management: (features: FeatureServices): VerbExtension =>
            fleetExtension({
              managed: managedOf(features),
              features,
              signals: sink,
              episodes,
              openAtStart,
              observer,
              store,
              now,
              outbox: { stampMessage, sizeRefusalOf, find: base.storage.deliveries.findManaged },
            }),
          current: (features: FeatureServices): VerbExtension =>
            fleetCurrentExtension({ features, episodes, openAtStart, store }),
        },
        options,
      ),
  };
}
