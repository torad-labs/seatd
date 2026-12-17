import { prepareAttemptFile, sealDatabaseFile } from "#adapters/host-files/database-files.adapter.ts";
import { openAttemptStore } from "#adapters/sqlite/attempt-leases.sqlite.ts";
import { openFleetStore } from "#adapters/sqlite/fleet.sqlite.ts";
import { stampMessage } from "#features/messaging/delivery.policy.ts";
import { sizeRefusalOf } from "#features/messaging/messaging-verbs.handler.ts";
import { type EpisodeExtensions, NO_EPISODE_EXTENSIONS } from "#features/seats/episode-extensions.port.ts";
import type { EpisodeId } from "#kernel/episode-id.ts";
import type { FeatureServices, VerbExtensionFactory } from "#server/feature-ports.port.ts";
import type { VerbExtension } from "#server/verb-extension.port.ts";
import { memoryAttemptStore } from "../extensions/attempt-leases/attempt-lease-store.memory.ts";
import type { AttemptLeaseStore } from "../extensions/attempt-leases/attempt-lease-store.port.ts";
import { createAttemptLeases } from "../extensions/attempt-leases/attempt-leases.service.ts";
import { fleetExtension } from "../extensions/fleet/fleet.service.ts";
import { createFleetObserver } from "../extensions/fleet/fleet-observer.service.ts";
import type { TaskStore } from "../extensions/fleet/task-store.port.ts";
import { createTaskSignals } from "../extensions/task-signals/task-signals.service.ts";
import type { RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { adoptStep } from "./disposal-steps.ts";

interface DaemonExtensions {
  readonly verbs: readonly VerbExtensionFactory[];
  readonly episodes: EpisodeExtensions;
}

interface AttemptLimits {
  readonly maxEvents?: number;
  readonly maxEnvironments?: number;
  readonly maxStreams?: number;
}

function compiledExtensions(
  base: RootBase,
  { signals, management }: { signals: VerbExtensionFactory; management: VerbExtensionFactory },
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
  return {
    verbs: [signals, management, attempts],
    episodes: NO_EPISODE_EXTENSIONS,
  };
}

interface SupervisionOptions {
  readonly config: DaemonConfig;
  readonly parts: {
    readonly storage?: "memory" | "sqlite";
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

export type { AttemptLimits, DaemonExtensions };
export function supervisionOf(
  base: RootBase,
  options: SupervisionOptions,
): {
  readonly observer: ReturnType<typeof createFleetObserver>;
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
  return {
    observer,
    onActivityReading: sink.onActivityReading,
    extensions:
      options.parts.extensions ??
      compiledExtensions(
        base,
        {
          signals: extension,
          management: (features: FeatureServices): VerbExtension =>
            fleetExtension({
              features,
              signals: sink,
              episodes,
              openAtStart,
              observer,
              store,
              now,
              outbox: { stampMessage, sizeRefusalOf, find: base.storage.deliveries.findManaged },
            }),
        },
        options,
      ),
  };
}
