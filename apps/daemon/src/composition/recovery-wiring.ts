import type { ShutdownSignals } from "#features/daemon/shutdown-signals.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type DaemonSlot, isDaemonReady, type RootBase } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import type { FleetGraph } from "./daemon-fleet.ts";
import type { SeatsGraph } from "./daemon-seats.ts";
import { deferStep } from "./disposal-steps.ts";
import { createDrainedSeatsResume, type ResumeDrained } from "./drained-seats.ts";
import { hasRecordedDone } from "./seat-done.ts";

interface RecoveryWiringDeps {
  readonly base: RootBase;
  readonly config: DaemonConfig;
  readonly daemon: DaemonSlot;
  readonly fleet: FleetGraph;
  readonly seatsGraph: SeatsGraph;
  readonly signals: ShutdownSignals;
}

/**
 * A terminal holder that stopped gracefully stopped every seat with it. Once a new holder answers, those
 * seats resume as after the daemon's own graceful stop (docs/cli-reference.md section 2.5), while the daemon
 * serves. A daemon that no longer serves leaves them to its next start, which finds its own run graceful
 * and resumes every seat stopped since that run began.
 */
function resumeAfterHolderStops(deps: RecoveryWiringDeps, resumeDrained: ResumeDrained): void {
  deps.seatsGraph.seats.onHolderReturned((stop: { readonly since: number }): void => {
    if (isDaemonReady(deps.daemon)) {
      void resumeDrained({ since: stop.since, endedSince: undefined }).catch((error: unknown) => {
        deps.base.logger.error("resuming drained seats after holder return failed", {
          since: stop.since,
          error,
        });
      });
    }
  });
}

export function buildRecovery(deps: RecoveryWiringDeps, stack: AsyncDisposableStack): ResumeDrained {
  const { base, seatsGraph } = deps;
  const resume = createDrainedSeatsResume({
    setting: deps.config.resumeAfterDrain,
    episodes: base.seatProcesses.episodes,
    declarations: deps.fleet.declarations,
    logger: base.logger,
    recovery: base.storage.recovery,
    clock: base.clock,
    isReady: (): boolean => isDaemonReady(deps.daemon),
    hasRecordedDone: (seat: SeatName): boolean =>
      hasRecordedDone({ results: base.storage.results, episodes: base.storage.episodes }, seat),
    newAttempt: (): string => base.ids.uuid(),
    cleanupRecoveryScopes: seatsGraph.cleanupRecoveryScopes,
    cancelLaunched: async (seat: SeatName, pid: number): Promise<void> => {
      if (seatsGraph.seats.list().some((row) => row.seat === seat && row.pid === pid && !row.hasExited)) {
        await seatsGraph.seats.kill(seat);
      }
    },
  });
  const stop = (): void => resume.stop?.();
  deps.signals.onShutdown(stop);
  deps.signals.onFatal(stop);
  deferStep(stack, "the drained-seat recovery", stop);
  resumeAfterHolderStops(deps, resume);
  return resume;
}
