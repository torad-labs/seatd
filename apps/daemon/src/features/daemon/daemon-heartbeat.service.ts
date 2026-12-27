import type { HostService, NotifyFailure } from "@seatd/host/host-service.port";
import type { Clock, TimerId } from "#kernel/clock.port.ts";
import type { Logger } from "#kernel/logger.port.ts";
import type { Result } from "#kernel/result.ts";
import type { DaemonCore } from "./daemon-core.types.ts";

interface Beating {
  readiness: Promise<Result<void, NotifyFailure>> | undefined;
  isReadySent: boolean;
  isStopped: boolean;
  timer: TimerId | undefined;
}

interface HeartbeatContext {
  readonly deps: DaemonHeartbeatDeps;
  readonly core: DaemonCore;
  readonly beating: Beating;
}

async function startHeartbeat(context: HeartbeatContext): Promise<void> {
  const { deps, beating } = context;
  const { readiness } = beating;
  if (readiness === undefined) {
    throw new Error("startHeartbeat before notifyReady");
  }
  const ready = await readiness;
  const intervalMs = deps.notifier.watchdogInterval();
  if (!ready.ok) {
    deps.logger.error("the service manager did not take readiness; retrying watchdog heartbeats anyway", {
      reason: ready.error.reason,
      hasWatchdog: intervalMs !== undefined,
    });
    if (intervalMs !== undefined) {
      armHeartbeat(context, intervalMs);
    }
    return;
  }
  beating.isReadySent = true;
  if (intervalMs === undefined) {
    deps.logger.info("readiness sent; no watchdog is armed");
    return;
  }
  armHeartbeat(context, intervalMs);
}

function armHeartbeat(context: HeartbeatContext, intervalMs: number): void {
  const { deps, core, beating } = context;
  if (beating.isStopped) {
    return;
  }
  beating.timer = deps.clock.setTimer(intervalMs, () => {
    beating.timer = undefined;
    core.inBackground(beat(context, intervalMs));
  });
}

async function beat(context: HeartbeatContext, intervalMs: number): Promise<void> {
  const { deps, beating } = context;
  if (beating.isStopped) {
    return;
  }
  if (!beating.isReadySent) {
    const retried = await deps.notifier.ready();
    if (retried.ok) {
      beating.isReadySent = true;
    } else {
      deps.logger.warn("retrying readiness notification failed", { reason: retried.error.reason });
    }
  }
  if (beating.isStopped) {
    return;
  }
  const beaten = await deps.notifier.heartbeat();
  if (!beaten.ok) {
    deps.logger.error("watchdog heartbeat failed; retrying while the service manager keeps its deadline", {
      reason: beaten.error.reason,
    });
  }
  armHeartbeat(context, intervalMs);
}

function stopHeartbeat(context: HeartbeatContext): void {
  const { deps, beating } = context;
  beating.isStopped = true;
  if (beating.timer !== undefined) {
    deps.clock.clearTimer(beating.timer);
    beating.timer = undefined;
  }
}

export interface DaemonHeartbeatDeps {
  /** The service manager, told the daemon is ready and alive. */
  readonly notifier: HostService;
  readonly clock: Clock;
  readonly logger: Logger;
}

/** The watchdog heartbeats, and the readiness they wait for. */
export interface DaemonHeartbeat {
  /** Tells the service manager the daemon is ready. Keeps the answer, which `start` waits for. */
  notifyReady(): void;
  /**
   * Heartbeats start only once the manager took readiness, and each beat is armed only after the previous
   * one answered. Failed notifications are retried; the manager still restarts a genuinely stalled daemon
   * when its watchdog deadline passes.
   */
  start(): Promise<void>;
  /** Latches: no beat is armed or sent after this, whatever was in flight (`Main.kt:1111-1133`). */
  stop(): void;
}

export function createDaemonHeartbeat(deps: DaemonHeartbeatDeps, core: DaemonCore): DaemonHeartbeat {
  const context: HeartbeatContext = {
    deps,
    core,
    beating: { readiness: undefined, isReadySent: false, isStopped: false, timer: undefined },
  };

  return {
    notifyReady(): void {
      context.beating.readiness = deps.notifier.ready();
    },
    start(): Promise<void> {
      return startHeartbeat(context);
    },
    stop(): void {
      stopHeartbeat(context);
    },
  };
}
