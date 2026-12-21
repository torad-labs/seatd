/*
 * The `--sync-agy --watch` loop's sleep, which a change cuts short. A change that comes while no sleep runs, as one
 * during a pass, is owed: the next sleep ends at once, so no change waits for the clock.
 */

interface Waker {
  sleep(ms: number): Promise<void>;
  wake(): void;
  /** Ends the sleep that runs, and every later one, at once. */
  stop(): void;
}

function createWaker(): Waker {
  let woken: (() => void) | undefined;
  let isOwed = false;
  let isStopped = false;
  return {
    sleep: (ms: number): Promise<void> => {
      if (isOwed || isStopped) {
        isOwed = false;
        return Promise.resolve();
      }
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          woken = undefined;
          resolve();
        }, ms);
        woken = (): void => {
          clearTimeout(timer);
          woken = undefined;
          resolve();
        };
      });
    },
    wake: (): void => {
      if (woken === undefined) {
        isOwed = true;
      } else {
        woken();
      }
    },
    stop: (): void => {
      isStopped = true;
      woken?.();
    },
  };
}

export type { Waker };
export { createWaker };
