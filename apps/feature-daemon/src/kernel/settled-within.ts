import type { Clock } from "./clock.port.ts";

/**
 * Waits until `work` settles, `ms` at most, and says whether it did. The work itself goes on past the wait: only the
 * waiting ends. Rejects when `work` does within the wait.
 */
export async function settledWithin(
  work: Promise<unknown>,
  { clock, ms }: { readonly clock: Clock; readonly ms: number },
): Promise<boolean> {
  const late = Promise.withResolvers<boolean>();
  const timer = clock.setTimer(ms, () => late.resolve(false));
  try {
    return await Promise.race([work.then(() => true), late.promise]);
  } finally {
    clock.clearTimer(timer);
  }
}
