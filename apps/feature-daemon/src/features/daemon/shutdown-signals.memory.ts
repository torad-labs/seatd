import type { ShutdownSignal, ShutdownSignals } from "./shutdown-signals.port.ts";

/** Signals and fatal errors a test raises by hand. */
export interface ShutdownSignalsMemory extends ShutdownSignals {
  raise(signal: ShutdownSignal): void;
  /** SIGHUP: settles once every reload it started has. */
  reload(): Promise<void>;
  fail(error: unknown): void;
}

export function createShutdownSignalsMemory(): ShutdownSignalsMemory {
  const shutdownHandlers: Array<(signal: ShutdownSignal) => void> = [];
  const reloadHandlers: Array<() => Promise<void>> = [];
  const fatalHandlers: Array<(error: unknown) => void> = [];

  function onShutdown(handler: (signal: ShutdownSignal) => void): void {
    shutdownHandlers.push(handler);
  }

  function onReload(handler: () => Promise<void>): void {
    reloadHandlers.push(handler);
  }

  function onFatal(handler: (error: unknown) => void): void {
    fatalHandlers.push(handler);
  }

  function raise(signal: ShutdownSignal): void {
    for (const handler of shutdownHandlers) {
      handler(signal);
    }
  }

  async function reload(): Promise<void> {
    await Promise.all(reloadHandlers.map((handler) => handler()));
  }

  function fail(error: unknown): void {
    for (const handler of fatalHandlers) {
      handler(error);
    }
  }

  return { onShutdown, onReload, onFatal, raise, reload, fail };
}
