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

export { changed, checkTime, type Limit };
