import {
  type ActivityHistoryService,
  createActivityHistoryService,
  type HistorySeat,
} from "#features/activity-history/activity-history.service.ts";
import {
  type ActivityRecorder,
  createActivityRecorder,
} from "#features/activity-history/activity-recorder.service.ts";
import type { StatusService } from "#features/status/status.service.ts";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { SeatName } from "#kernel/seat-name.ts";
import { type DaemonSlot, isDaemonReady } from "./daemon-base.ts";
import type { DaemonConfig } from "./daemon-config.ts";
import { deferStep } from "./disposal-steps.ts";
import { createHistoryReadingsBridge, createNamedSeatsBridge } from "./reading-bridges.ts";
import { DEFAULT_ACTIVITY_HISTORY_ENTRIES } from "./runtime-settings.ts";

/*
 * The daemon's record of each seat's activity (docs/agent-integration.md, activityHistory). The fleet makes the recorder
 * with status, which hands it every reading, and the server's wiring the history the verb reads with its sweep:
 * every few seconds while the daemon serves, it reads the seats no status or list call read lately, so each change
 * is recorded within seconds of it.
 */

/** How often the sweep runs. A seat read within half of it is not read again, so a change waits at most 7.5 s. */
const SWEEP_INTERVAL_MS = 5000;

/** What the sweep keeps between its runs. */
interface SweepState {
  timer: TimerId | undefined;
  /** The sweep in flight. */
  sweep: Promise<void> | undefined;
  isStopped: boolean;
}

/** The record status feeds, kept to the configured bound of changes per seat. */
function activityRecorderOf(config: Pick<DaemonConfig, "activityHistoryEntries">): ActivityRecorder {
  return createActivityRecorder({
    maxEntries: config.activityHistoryEntries ?? DEFAULT_ACTIVITY_HISTORY_ENTRIES,
  });
}

/** What the history is built over: the record status feeds, the daemon's seats, and status, which reads them. */
interface ActivityHistoryParts {
  readonly recorder: ActivityRecorder;
  readonly seats: { list(): readonly HistorySeat[]; seatOf?(name: SeatName): SeatName };
  readonly status: Pick<StatusService, "activityStateOf">;
}

interface ActivityHistoryWiring extends ActivityHistoryParts {
  readonly base: { readonly clock: Clock; readonly logger: Logger };
  /** The daemon, which the sweep reads seats only while it serves. */
  readonly daemon: DaemonSlot;
}

/** Arms the next sweep, which runs only while the daemon is ready and never overlaps the one before. */
function armSweep(deps: ActivityHistoryWiring, history: ActivityHistoryService, state: SweepState): void {
  if (state.isStopped) {
    return;
  }
  state.timer = deps.base.clock.setTimer(SWEEP_INTERVAL_MS, (): void => {
    state.timer = undefined;
    if (!isDaemonReady(deps.daemon)) {
      armSweep(deps, history, state);
      return;
    }
    state.sweep = history
      .sweep()
      .catch((error: unknown): void =>
        deps.base.logger.warn("activity sweep failed; sweeping again later", { error }),
      )
      .then((): void => {
        state.sweep = undefined;
        armSweep(deps, history, state);
      });
  });
}

/** The history the verb reads, over the root's bridges; the root and the server's test world both build it here. */
function activityHistoryOf(parts: ActivityHistoryParts, clock: Pick<Clock, "now">): ActivityHistoryService {
  return createActivityHistoryService({
    recorder: parts.recorder,
    seats: createNamedSeatsBridge(parts.seats),
    readings: createHistoryReadingsBridge(parts.status),
    clock,
    sweepIntervalMs: SWEEP_INTERVAL_MS,
  });
}

/** The history the verb reads, its sweep armed, and stopped at disposal ahead of the status it reads. */
function buildActivityHistory(
  deps: ActivityHistoryWiring,
  stack: AsyncDisposableStack,
): ActivityHistoryService {
  const history = activityHistoryOf(deps, deps.base.clock);
  const state: SweepState = { timer: undefined, sweep: undefined, isStopped: false };
  armSweep(deps, history, state);
  deferStep(stack, "the activity sweep", async (): Promise<void> => {
    state.isStopped = true;
    if (state.timer !== undefined) {
      deps.base.clock.clearTimer(state.timer);
    }
    await state.sweep;
  });
  return history;
}

export { activityHistoryOf, activityRecorderOf, buildActivityHistory };
