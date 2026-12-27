import type { HostService } from "@seatd/host/host-service.port";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { VerbsInFlight } from "./daemon.types.ts";
import type { DaemonServer } from "./daemon-server.port.ts";
import { LATE_LOOP_MS, lateLoopLine, verbsOver } from "./late-loop.policy.ts";

/*
 * The watch on the daemon's main loop (docs/agent-integration.md, section 10.1). A timer on the loop fires every TICK_MS, and
 * each time it notes when it ran and which verbs had entered. A tick that runs more than LATE_LOOP_MS after it was
 * due means the loop was held that long, by work that did not yield or by the process being stopped: once the loop
 * runs again, the tick writes one warning that says how late it ran, the verbs in flight over that stretch, and how
 * much of the watchdog's limit it used. The beat is a timer on the same loop, so a loop held that long held the beat.
 */

/** How often the loop is looked at. */
const TICK_MS = 500;

interface MainLoopWatchDeps {
  readonly clock: Clock;
  readonly logger: Logger;
  readonly server: Pick<DaemonServer, "verbsInFlight">;
  readonly notifier: Pick<HostService, "watchdogLimit">;
}

interface MainLoopWatch {
  /** Starts looking; a watch already started goes on as it was. */
  start(): void;
  stop(): void;
}

interface Watching {
  timer: TimerId | undefined;
  /** When the last tick ran, by the monotonic clock, and the verbs as they stood then. */
  lastAt: number;
  lastVerbs: VerbsInFlight;
}

function createMainLoopWatch(deps: MainLoopWatchDeps): MainLoopWatch {
  const { clock, logger, server, notifier } = deps;
  const watching: Watching = { timer: undefined, lastAt: 0, lastVerbs: { running: {}, entered: {} } };

  function note(): void {
    watching.lastAt = clock.monotonicMs();
    watching.lastVerbs = server.verbsInFlight();
    watching.timer = clock.setTimer(TICK_MS, tick);
  }

  function tick(): void {
    const lateMs = clock.monotonicMs() - watching.lastAt - TICK_MS;
    if (lateMs > LATE_LOOP_MS) {
      const line = lateLoopLine({
        lateMs,
        verbs: verbsOver(watching.lastVerbs, server.verbsInFlight()),
        watchdogLimitMs: notifier.watchdogLimit(),
      });
      logger.warn(line.message, line.fields);
    }
    note();
  }

  return {
    start(): void {
      if (watching.timer === undefined) {
        note();
      }
    },
    stop(): void {
      if (watching.timer !== undefined) {
        clock.clearTimer(watching.timer);
        watching.timer = undefined;
      }
    },
  };
}

export type { MainLoopWatch };
export { createMainLoopWatch };
