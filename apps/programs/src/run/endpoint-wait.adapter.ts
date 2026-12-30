import { watchEndpoint } from "../composition/platform.ts";
import { EndpointDeadlineError } from "./late-cleanup.policy.ts";

interface Limit {
  readonly deadline: number;
  readonly signal: AbortSignal;
}

function checkTime({ deadline, signal }: Limit): void {
  signal.throwIfAborted();
  if (Date.now() >= deadline) {
    throw new EndpointDeadlineError();
  }
}

/** Subscribe before reading. A write during the read must wake the next pass too. */
async function changed<T>(directory: string, limit: Limit, read: () => Promise<T | undefined>): Promise<T> {
  checkTime(limit);
  let wake = Promise.withResolvers<void>();
  let failure: unknown;
  function notify(error?: unknown): void {
    failure ??= error;
    wake.resolve();
  }
  let stop = watchEndpoint(directory, notify);
  const resume = (): void => wake.resolve();
  const timer = setTimeout(resume, limit.deadline - Date.now());
  limit.signal.addEventListener("abort", resume);

  async function next(): Promise<T> {
    checkTime(limit);
    if (failure !== undefined) {
      throw failure;
    }
    const value = await read();
    checkTime(limit);
    if (value !== undefined) {
      return value;
    }
    await wake.promise;
    wake = Promise.withResolvers<void>();
    const previous = stop;
    stop = watchEndpoint(directory, notify);
    previous();
    return await next();
  }

  try {
    return await next();
  } finally {
    stop();
    clearTimeout(timer);
    limit.signal.removeEventListener("abort", resume);
  }
}

const MAX_SLEEP_SLICE_MS = 2_147_483_647;

/** Waits `ms`, or until the limit's signal aborts, and then holds the limit. */
async function pause(limit: Limit, ms: number): Promise<void> {
  const waited = Promise.withResolvers<void>();
  const wake = (): void => waited.resolve();
  const timer = setTimeout(wake, ms);
  limit.signal.addEventListener("abort", wake);
  try {
    await waited.promise;
  } finally {
    clearTimeout(timer);
    limit.signal.removeEventListener("abort", wake);
  }
  checkTime(limit);
}

/** Sleeps until `targetMs` (or aborts immediately on `signal`) without throwing `EndpointDeadlineError` on expiry. */
async function sleepUntilOrAbort(targetMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const remaining = targetMs - Date.now();
  if (remaining <= 0) {
    return;
  }
  const waited = Promise.withResolvers<void>();
  const wake = (): void => waited.resolve();
  const timer = setTimeout(wake, Math.min(remaining, MAX_SLEEP_SLICE_MS));
  signal.addEventListener("abort", wake);
  try {
    await waited.promise;
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", wake);
  }
  signal.throwIfAborted();
}

export { changed, checkTime, type Limit, pause, sleepUntilOrAbort };
