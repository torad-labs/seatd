import type { CheckSession } from "./check-session.port.ts";

/*
 * The check's waits, all on what the session sees: until something is found on the timeline, until nothing new has
 * been seen for a while, or for a fixed time. Each looks again whenever a line arrives, and gives up at its deadline.
 */

/** Resolves with what `find` answers as soon as it answers, or undefined once `ms` have passed. */
function waitFor<T>(
  session: CheckSession,
  input: { readonly ms: number; find(): T | undefined },
): Promise<T | undefined> {
  const found = input.find();
  if (found !== undefined || input.ms <= 0) {
    return Promise.resolve(found);
  }
  const { promise, resolve } = Promise.withResolvers<T | undefined>();
  const finish = (value: T | undefined): void => {
    clearTimeout(deadline);
    stop();
    resolve(value);
  };
  const stop = session.watch(() => {
    const now = input.find();
    if (now !== undefined) {
      finish(now);
    }
  });
  const deadline = setTimeout(() => finish(input.find()), input.ms);
  return promise;
}

/** Resolves true once nothing new was seen for `quietMs`, or false when `ms` pass first. */
function waitForQuiet(
  session: CheckSession,
  input: { readonly quietMs: number; readonly ms: number },
): Promise<boolean> {
  const { promise, resolve } = Promise.withResolvers<boolean>();
  let quiet = setTimeout(() => finish(true), input.quietMs);
  const finish = (isQuiet: boolean): void => {
    clearTimeout(quiet);
    clearTimeout(deadline);
    stop();
    resolve(isQuiet);
  };
  const stop = session.watch(() => {
    clearTimeout(quiet);
    quiet = setTimeout(() => finish(true), input.quietMs);
  });
  const deadline = setTimeout(() => finish(false), input.ms);
  return promise;
}

function pause(ms: number): Promise<void> {
  return Bun.sleep(Math.max(0, ms));
}

export { pause, waitFor, waitForQuiet };
