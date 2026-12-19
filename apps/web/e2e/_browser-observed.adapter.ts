interface Waiter {
  isMet(): boolean;
  resume(): void;
}

interface Wait {
  describe(): string | Promise<string>;
}

/** Every wait that has not ended. A test the runner stops at its limit leaves its waits here to be named. */
const stillWaiting = new Set<Wait>();

/** Follows `wait` so that, while it has not ended, `reportStillWaiting` can say what it is waiting for. */
function awaiting<Result>(describe: () => string | Promise<string>, wait: Promise<Result>): Promise<Result> {
  const entry: Wait = { describe };
  stillWaiting.add(entry);
  return wait.finally(() => {
    stillWaiting.delete(entry);
  });
}

/** A bound one wait may carry: how long it may take, and what it saw when that passed. */
interface WaitBound {
  readonly limitMs: number;
  details(): string | Promise<string>;
}

/** How long a fixture's wait may take, and what it waits for, in words that finish "still waiting for". */
interface Deadline {
  readonly limitMs: number;
  readonly description: string;
}

/**
 * `wait`, failing once `limitMs` has passed and naming what it waited for. For the waits a fixture makes outside a
 * test's body, in a hook: the runner ends a hook at its budget saying only that a hook timed out, so each such wait
 * carries a deadline of its own, shorter than the hook's, and `reportStillWaiting` names it while it is open. It ends
 * the wait, not what was waited for: a process it timed out on is left running.
 */
function withinDeadline<Result>(wait: Promise<Result>, deadline: Deadline): Promise<Result> {
  const expiry = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    expiry.reject(new Error(`Still waiting after ${deadline.limitMs} ms for ${deadline.description}`));
  }, deadline.limitMs);
  return awaiting(
    () => deadline.description,
    Promise.race([wait, expiry.promise]).finally(() => clearTimeout(timer)),
  );
}

async function describeWait(entry: Wait): Promise<string> {
  try {
    return await entry.describe();
  } catch (error: unknown) {
    return `(what it waited for could not be read: ${String(error)})`;
  }
}

/**
 * Names, on stderr, each wait the test that just ended left open: a timed-out test is otherwise only "timed out".
 * It sets no deadline and decides nothing; a test that passed has no wait left.
 */
async function reportStillWaiting(): Promise<void> {
  const open = [...stillWaiting];
  stillWaiting.clear();
  for (const entry of open) {
    process.stderr.write(`  still waiting for: ${await describeWait(entry)}\n`);
  }
}

/**
 * What a browser test waits for at the transport. The code that makes an observation says so with `changed()`,
 * and whoever waits resumes at that moment. No pause is polled, so no machine's speed decides whether the
 * observation counts. A wait is unbounded unless it passes a `bound`, which fails at its limit naming what it saw;
 * an unbounded wait that never ends is ended by the test's own timeout, and `reportStillWaiting` then names it.
 */
class Observed {
  readonly #waiters: Waiter[] = [];

  /** Call after every change to what is observed: a socket opened or closed, a message held, a reply read. */
  changed(): void {
    for (const waiter of this.#waiters.splice(0)) {
      if (waiter.isMet()) {
        waiter.resume();
      } else {
        this.#waiters.push(waiter);
      }
    }
  }

  /**
   * Resolves at once when `isMet` already holds, else at the first `changed()` after which it does. With `bound`, the
   * wait fails at its limit naming what it saw then, so a test that waits for an event that never comes says why
   * rather than waiting for the runner's timeout to end it.
   */
  when(isMet: () => boolean, description: string, bound?: WaitBound): Promise<void> {
    if (isMet()) {
      return Promise.resolve();
    }
    const resumed = Promise.withResolvers<void>();
    const waiter: Waiter = { isMet, resume: () => resumed.resolve() };
    this.#waiters.push(waiter);
    const wait = resumed.promise;
    if (bound === undefined) {
      return awaiting(() => description, wait);
    }
    const readDetails = (): Promise<string> => Promise.resolve().then(() => bound.details());
    const expiry = Promise.withResolvers<never>();
    const timer = setTimeout(() => {
      const at = this.#waiters.indexOf(waiter);
      if (at >= 0) {
        this.#waiters.splice(at, 1);
      }
      void readDetails().then(
        (text) =>
          expiry.reject(new Error(`Still waiting after ${bound.limitMs} ms for ${description}; saw ${text}`)),
        (error: unknown) =>
          expiry.reject(
            new Error(
              `Still waiting after ${bound.limitMs} ms for ${description}; unreadable: ${String(error)}`,
            ),
          ),
      );
    }, bound.limitMs);
    return awaiting(
      async () => `${description}; saw ${await readDetails()}`,
      Promise.race([wait, expiry.promise]).finally(() => clearTimeout(timer)),
    );
  }
}

export type { WaitBound };
export { awaiting, Observed, reportStillWaiting, withinDeadline };
