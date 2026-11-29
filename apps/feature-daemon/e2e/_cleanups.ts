import { type BootedDaemon, type BootOptions, bootDaemon, makeHome } from "./_harness.ts";

/** What an e2e test file registers as it boots homes, daemons and children, run after each test. */
export interface Cleanups {
  /** Registers a cleanup. The last one registered runs first. */
  add(cleanup: () => Promise<void> | void): void;
  /** Runs every registered cleanup, last in first out, one at a time. Pass it to `afterEach`. */
  runAll(): Promise<void>;
  /** A fresh home and a booted daemon over it. The daemon stops and the home goes after the test. */
  startDaemon(options?: BootOptions): Promise<BootedDaemon>;
}

export function createCleanups(): Cleanups {
  const pending: Array<() => Promise<void> | void> = [];
  const add = (cleanup: () => Promise<void> | void): void => {
    pending.push(cleanup);
  };
  return {
    add,
    runAll: async (): Promise<void> => {
      while (pending.length > 0) {
        await pending.pop()?.();
      }
    },
    startDaemon: async (options?: BootOptions): Promise<BootedDaemon> => {
      const home = await makeHome();
      const daemon = await bootDaemon(home, options);
      add(async () => {
        await daemon.stop().catch(() => undefined);
        await home.remove();
      });
      return daemon;
    },
  };
}
