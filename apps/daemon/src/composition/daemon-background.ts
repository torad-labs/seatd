import {
  createDaemonLifecycle,
  type DaemonLifecycle,
} from "#features/daemon/daemon-lifecycle-blocks.service.ts";
import { createHistoryRetention, type HistoryRetention } from "#features/daemon/history-retention.service.ts";
import type { InboxRuntime } from "#features/messaging/inbox-runtime.service.ts";
import { createMessagingPump, type MessagingPump } from "#features/messaging/messaging-pump.service.ts";
import { type DaemonSlot, isDaemonReady, type RootBase } from "./daemon-base.ts";
import type { FleetGraph } from "./daemon-fleet.ts";
import { deferStep } from "./disposal-steps.ts";
import type { ResumeDrained } from "./drained-seats.ts";

/** The daemon's background blocks, armed once it runs and stopped, last first, at its disposal. */
export function daemonLifecycleOf(options: {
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
  const history: HistoryRetention = createHistoryRetention({
    stores: [
      { name: "journal", prune: base.storage.journal.prune },
      { name: "outbox", prune: base.storage.deliveries.prune },
    ],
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
      name: "history-retention",
      arm: (): void => history.arm(),
      stop: (): void => history.stop(),
    },
    {
      name: "drained-recovery",
      settled: (): Promise<void> => resumeDrained.settled?.() ?? Promise.resolve(),
      stop: (): void => resumeDrained.stop?.(),
    },
  ]);
  deferStep(
    stack,
    "the daemon blocks (messaging pump, turn inbox, history retention)",
    (): Promise<void> => lifecycle.stopAll(),
  );
  return lifecycle;
}
