import {
  MANAGED_HELD_CAPABILITIES,
  MANAGED_LAUNCH_GROUP_CAPABILITY,
  MANAGED_LAUNCH_RESTORE_CAPABILITY,
  MANAGED_LAUNCH_SCOPED_CAPABILITY,
} from "@seatd/protocol/managed-pipes";
import { prepareAttemptFile } from "#adapters/host-files/database-files.adapter.ts";
import { openAttemptStore } from "#adapters/sqlite/attempt-leases.sqlite.ts";
import { unknownMessageFailure } from "#features/messaging/messaging-verbs.handler.ts";
import type { FeatureServices, VerbExtensionFactory } from "#server/feature-ports.port.ts";
import type { VerbExtension } from "#server/verb-extension.port.ts";
import { memoryAttemptStore } from "../extensions/attempt-leases/attempt-lease-store.memory.ts";
import type { AttemptLeaseStore } from "../extensions/attempt-leases/attempt-lease-store.port.ts";
import { createAttemptLeases } from "../extensions/attempt-leases/attempt-leases.service.ts";
import { createMessageWithdrawal } from "../extensions/message-withdrawal/message-withdrawal.service.ts";
import { createProcessEvents } from "../extensions/process-events/process-events.service.ts";
import type { Containment } from "./containment.ts";
import type { DaemonSlot, RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { adoptStep } from "./disposal-steps.ts";

interface DaemonExtensions {
  readonly verbs: readonly VerbExtensionFactory[];
}

interface AttemptLimits {
  readonly maxEvents?: number;
  readonly maxEnvironments?: number;
  readonly maxStreams?: number;
}

type OwnExtensions = Record<"signals" | "management" | "managed" | "current", VerbExtensionFactory> & {
  readonly canScope: boolean;
};

// `managed` answers `send` and reads `takeOver`. Both came after every capability above, so they are the last that the
// compiled extensions add to the hello. A daemon that hosts programs lists `program-control-v1` after them.
const heldSessions = (): VerbExtension => ({ capabilities: MANAGED_HELD_CAPABILITIES, verbs: new Map() });

function compiledExtensions(
  base: RootBase,
  { signals, management, managed, current, canScope }: OwnExtensions,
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
        logger: base.logger,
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
  const scopedLaunches: VerbExtensionFactory[] = [];
  if (canScope) {
    scopedLaunches.push(() => ({ capabilities: [MANAGED_LAUNCH_SCOPED_CAPABILITY], verbs: new Map() }));
  }
  const withdrawal = (features: FeatureServices): VerbExtension =>
    createMessageWithdrawal({ features, unknownMessage: unknownMessageFailure });
  return {
    verbs: [
      signals,
      management,
      attempts,
      managed,
      processes,
      managedLaunches,
      current,
      withdrawal,
      ...scopedLaunches,
      heldSessions,
    ],
  };
}

interface SupervisionOptions {
  readonly containment: Pick<Containment, "membership" | "scopes" | "userManager">;
  /** Read once the daemon exists: a lost session is started again only while it serves. */
  readonly daemon: DaemonSlot;
  readonly config: DaemonConfig;
  readonly parts: {
    readonly storage?: "memory" | "sqlite" | undefined;
    readonly bootId?: string;
    readonly extensions?: DaemonExtensions;
    readonly taskSignalStallMs?: number;
    readonly attemptLimits?: AttemptLimits | undefined;
  };
  readonly stack: AsyncDisposableStack;
}

export { type AttemptLimits, compiledExtensions, type DaemonExtensions, type SupervisionOptions };
