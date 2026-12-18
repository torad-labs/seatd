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
 * and whoever waits resumes at that moment. No pause is polled and no deadline is set here, so no machine's
 * speed decides whether the observation counts; a wait that never ends is ended by the test's own timeout, and
 * `reportStillWaiting` then names it.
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

  /** Resolves at once when `isMet` already holds, else at the first `changed()` after which it does. */
  when(isMet: () => boolean, description: string): Promise<void> {
    if (isMet()) {
      return Promise.resolve();
    }
    return awaiting(
      () => description,
      new Promise((resume) => {
        this.#waiters.push({ isMet, resume });
      }),
    );
  }
}

export { awaiting, Observed, reportStillWaiting };
