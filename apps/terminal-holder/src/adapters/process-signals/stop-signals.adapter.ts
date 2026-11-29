/*
 * The process's own signals and failures. SIGTERM and SIGINT stop the holder (doc 20 section 3). An uncaught
 * exception or an unhandled rejection reaches the fatal handler, which the root logs: the holder keeps running,
 * since its exit would hang up every terminal it holds. Disposing removes every listener this adapter added.
 */

export type StopSignal = "SIGTERM" | "SIGINT";

export interface StopSignals extends Disposable {
  /** Calls `handler` on each SIGTERM or SIGINT. */
  onStop(handler: (signal: StopSignal) => void): void;
  /** Calls `handler` on each uncaught exception and unhandled rejection. */
  onFatal(handler: (failure: unknown) => void): void;
}

export function createStopSignals(): StopSignals {
  const removals: (() => void)[] = [];
  const listen = (signal: StopSignal, handler: (signal: StopSignal) => void): void => {
    const listener = (): void => handler(signal);
    process.on(signal, listener);
    removals.push((): void => {
      process.off(signal, listener);
    });
  };
  return {
    onStop: (handler: (signal: StopSignal) => void): void => {
      listen("SIGTERM", handler);
      listen("SIGINT", handler);
    },
    onFatal: (handler: (failure: unknown) => void): void => {
      const onException = (error: Error): void => handler(error);
      const onRejection = (reason: unknown): void => handler(reason);
      process.on("uncaughtException", onException);
      process.on("unhandledRejection", onRejection);
      removals.push((): void => {
        process.off("uncaughtException", onException);
        process.off("unhandledRejection", onRejection);
      });
    },
    [Symbol.dispose]: (): void => {
      for (const remove of removals.splice(0)) {
        remove();
      }
    },
  };
}
