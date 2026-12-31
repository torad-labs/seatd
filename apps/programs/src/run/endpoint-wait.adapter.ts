import { watchEndpoint } from "../composition/platform.ts";
import { EndpointDeadlineError } from "./late-cleanup.policy.ts";

const MAX_DELAY = 2_147_483_647;

interface Limit {
  readonly deadline: number;
  readonly signal: AbortSignal;
}

/**
 * Arms a timer that invokes `onExpire` once `Date.now() >= deadlineMs`, clamping and re-arming across
 * 32-bit `setTimeout` slices (`MAX_DELAY = 2_147_483_647` ms, ~24.85 days) so long-horizon deadlines
 * never overflow to 1 ms. Returns an idempotent cancellation callback.
 */
function armDeadlineTimer(deadlineMs: number, onExpire: () => void): () => void {
  let timer: ReturnType<typeof setTimeout>;
  function schedule(): void {
    const delay = Math.max(0, Math.min(MAX_DELAY, deadlineMs - Date.now()));
    timer = setTimeout(() => {
      if (Date.now() < deadlineMs) {
        schedule();
      } else {
        onExpire();
      }
    }, delay);
  }
  schedule();
  return () => clearTimeout(timer);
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
  const cancelTimer = armDeadlineTimer(limit.deadline, resume);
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
    cancelTimer();
    limit.signal.removeEventListener("abort", resume);
  }
}

/** Waits `ms`, or until the limit's signal aborts, and then holds the limit. */
async function pause(limit: Limit, ms: number): Promise<void> {
  await sleepUntilOrAbort(Math.min(limit.deadline, Date.now() + ms), limit.signal);
  checkTime(limit);
}

/** Sleeps until `targetMs` (or aborts immediately on `signal`) without throwing `EndpointDeadlineError` on expiry. */
async function sleepUntilOrAbort(targetMs: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  if (targetMs - Date.now() <= 0) {
    return;
  }
  const waited = Promise.withResolvers<void>();
  const wake = (): void => waited.resolve();
  const cancelTimer = armDeadlineTimer(targetMs, wake);
  signal.addEventListener("abort", wake);
  try {
    await waited.promise;
  } finally {
    cancelTimer();
    signal.removeEventListener("abort", wake);
  }
  signal.throwIfAborted();
}

export { armDeadlineTimer, changed, checkTime, type Limit, MAX_DELAY, pause, sleepUntilOrAbort };
