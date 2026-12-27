import type { DaemonEffect, DaemonLifecycleEvent, DaemonState, StartupProgress } from "./daemon.types.ts";

function progress(options: { isScanned: boolean; isTokenWritten: boolean }): StartupProgress {
  return { hasScannedForeignScopes: options.isScanned, hasWrittenHostToken: options.isTokenWritten };
}

const FRESH = progress({ isScanned: false, isTokenWritten: false });

export const SCANNED = progress({ isScanned: true, isTokenWritten: false });
export const TOKEN_WRITTEN = progress({ isScanned: false, isTokenWritten: true });

export const booting: DaemonState = { kind: "booting" };
export const leased: DaemonState = { kind: "leased", startup: FRESH };
export const bound: DaemonState = { kind: "bound", startup: FRESH };
export const recovered: DaemonState = { kind: "recovered", startup: FRESH };
export const ready: DaemonState = { kind: "ready" };
export const quiesced: DaemonState = { kind: "quiesced" };
export const draining: DaemonState = { kind: "draining" };
export const finalizing: DaemonState = { kind: "finalizing" };
export const stoppedClean: DaemonState = { kind: "stopped", exitCode: 0 };
export const stoppedFailed: DaemonState = { kind: "stopped", exitCode: 1 };
export const crashed: DaemonState = { kind: "crashed" };

export const SIGTERM: DaemonLifecycleEvent = { kind: "shutdownSignal", signal: "SIGTERM" };
export const SIGINT: DaemonLifecycleEvent = { kind: "shutdownSignal", signal: "SIGINT" };
export const ERROR: DaemonLifecycleEvent = { kind: "uncaughtError", message: "boom" };

export const DRAIN_EFFECTS: readonly DaemonEffect[] = [
  { kind: "stopHeartbeat" },
  { kind: "notifyStopping" },
  { kind: "closeAdmission" },
  { kind: "armForceDeadline", deadlineMs: 15_000 },
  { kind: "drainSeats", deadlineMs: 15_000 },
];

export const CRASH_EFFECTS: readonly DaemonEffect[] = [
  { kind: "stopHeartbeat" },
  { kind: "stampLiveSeats", reason: "faultTruncated" },
  { kind: "killAllSeats" },
  { kind: "exit", code: 1 },
];

export interface Row {
  readonly name: string;
  readonly from: DaemonState;
  readonly event: DaemonLifecycleEvent;
  readonly to: DaemonState;
  readonly effects: readonly DaemonEffect[];
}

export function rejection(from: DaemonState, event: DaemonLifecycleEvent): Row {
  return {
    name: `${from.kind} rejects ${event.kind}`,
    from,
    event,
    to: from,
    effects: [{ kind: "rejected", event: event.kind, state: from.kind }],
  };
}
