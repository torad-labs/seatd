import { sayOnStderr } from "@seatd/host/stderr/say-on-stderr";
import type { ShutdownSignal, ShutdownSignals } from "#features/daemon/shutdown-signals.port.ts";

/** Disposing it removes every listener it added, which gives the signals their default action back. */
export interface ProcessSignalsAdapter extends ShutdownSignals, Disposable {}

/**
 * `ShutdownSignals` over `process.on`. Once a shutdown handler is registered, SIGTERM and SIGINT no
 * longer end the process; the daemon decides when it exits. Once a reload handler is, SIGHUP no longer
 * ends it either, as it does by default: each SIGHUP starts a reload, so a daemon run in a terminal
 * outlives the terminal's close. An error nothing caught, thrown or rejected, reaches the fatal handler
 * instead of ending the process (`Main.kt:1328-1331`).
 */
export function createProcessSignalsAdapter(): ProcessSignalsAdapter {
  const removals: Array<() => void> = [];

  function onSignal(signal: ShutdownSignal, handler: (signal: ShutdownSignal) => void): void {
    const listener = (): void => handler(signal);
    process.on(signal, listener);
    removals.push(() => process.off(signal, listener));
  }

  return {
    onShutdown(handler: (signal: ShutdownSignal) => void): void {
      onSignal("SIGTERM", handler);
      onSignal("SIGINT", handler);
    },
    onReload(handler: () => Promise<void>): void {
      const listener = (): void => {
        void handler().catch((error: unknown) => {
          sayOnStderr(`seatd: SIGHUP reload handler rejected: ${String(error)}`);
        });
      };
      process.on("SIGHUP", listener);
      removals.push(() => process.off("SIGHUP", listener));
    },
    onFatal(handler: (error: unknown) => void): void {
      const onException = (error: Error): void => handler(error);
      const onRejection = (reason: unknown): void => handler(reason);
      process.on("uncaughtException", onException);
      process.on("unhandledRejection", onRejection);
      removals.push(() => process.off("uncaughtException", onException));
      removals.push(() => process.off("unhandledRejection", onRejection));
    },
    [Symbol.dispose](): void {
      for (const remove of removals.splice(0)) {
        remove();
      }
    },
  };
}
