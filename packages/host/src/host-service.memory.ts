import type { HostService, NotifyFailure } from "./host-service.port.ts";
import { err, ok, type Result } from "./result.ts";

/** What the manager in memory was told: readiness, a beat, or the stop. */
export type ManagerMessage = "ready" | "heartbeat" | "stopping";

/** One message the manager took, and when. The memory keeps no clock: its messages are all at 0. */
export interface ToldMessage {
  readonly message: ManagerMessage;
  readonly at: number;
}

/** A service manager in memory: it keeps every message it took, in order, and fails the ones a test tells it to. */
export interface HostServiceMemory extends HostService {
  told(): readonly ToldMessage[];
  failReady(reason: string): void;
  failHeartbeats(reason: string): void;
  acceptHeartbeats(): void;
}

export interface HostServiceMemoryOptions {
  /** Absent, the process runs under no manager, and nothing it says is kept. */
  readonly isManaged?: boolean | undefined;
  /** The beat the manager asks for; absent, no watchdog is armed. */
  readonly watchdogIntervalMs?: number | undefined;
  /** The manager's limit between beats; absent, the process reports none. */
  readonly watchdogLimitMs?: number | undefined;
}

export function createHostServiceMemory(options: HostServiceMemoryOptions = {}): HostServiceMemory {
  const told: ToldMessage[] = [];
  const failures: { ready: string | undefined; heartbeat: string | undefined } = {
    ready: undefined,
    heartbeat: undefined,
  };
  let isReadyTold = false;
  const isManaged = options.isManaged ?? false;
  // With no manager there is nobody to tell, so nothing is kept.
  const take = (message: ManagerMessage): void => {
    if (isManaged) {
      told.push({ message, at: 0 });
    }
  };

  function ready(): Promise<Result<void, NotifyFailure>> {
    if (failures.ready !== undefined) {
      return Promise.resolve(err({ reason: failures.ready }));
    }
    if (!isReadyTold) {
      isReadyTold = true;
      take("ready");
    }
    return Promise.resolve(ok());
  }

  function heartbeat(): Promise<Result<void, NotifyFailure>> {
    if (failures.heartbeat !== undefined) {
      return Promise.resolve(err({ reason: failures.heartbeat }));
    }
    take("heartbeat");
    return Promise.resolve(ok());
  }

  function stopping(): Promise<Result<void, NotifyFailure>> {
    take("stopping");
    return Promise.resolve(ok());
  }

  return {
    isManaged,
    ownVariables: [],
    ready,
    heartbeat,
    stopping,
    watchdogInterval: (): number | undefined => options.watchdogIntervalMs,
    watchdogLimit: (): number | undefined => options.watchdogLimitMs,
    told: (): readonly ToldMessage[] => [...told],
    failReady: (reason: string): void => {
      failures.ready = reason;
    },
    failHeartbeats: (reason: string): void => {
      failures.heartbeat = reason;
    },
    acceptHeartbeats: (): void => {
      failures.heartbeat = undefined;
    },
  };
}
