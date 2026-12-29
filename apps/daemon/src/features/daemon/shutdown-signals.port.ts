export type ShutdownSignal = "SIGTERM" | "SIGINT";

/**
 * What the process tells the daemon from outside: a request to stop, a request to reload what reloads
 * (SIGHUP), or an error nothing caught.
 */
export interface ShutdownSignals {
  onShutdown(handler: (signal: ShutdownSignal) => void): void;
  /**
   * SIGHUP: read again what reloads without a restart, the harness profiles file today
   * (docs/harness-profiles.md). The handler's promise settles once the reload has; it never rejects.
   */
  onReload(handler: () => Promise<void>): void;
  onFatal(handler: (error: unknown) => void): void;
}
