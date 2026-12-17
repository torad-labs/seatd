/*
 * What a test waits for while a real process, a socket or a drain gets there. The wait is bounded and says what
 * never happened: a regression that stops it happening would otherwise strand the test, and with it whatever its
 * `finally` had to clean up.
 */

/** What a test waits for happens in milliseconds; past this it never will, and the test says so. */
const WAIT_BOUND_MS = 5000;

async function waitUntil(predicate: () => boolean, what = "what the test waited for"): Promise<void> {
  const until = Date.now() + WAIT_BOUND_MS;
  while (!predicate()) {
    if (Date.now() > until) {
      throw new Error(`never saw ${what} within ${WAIT_BOUND_MS} ms`);
    }
    await Bun.sleep(1);
  }
}

/** Turns of the event loop past what reading a line sent over an in-memory channel takes. */
const READ_TURNS = 20;

/**
 * Lets the translator read what was sent to it over an in-memory channel, where reading it shows Desktop nothing
 * a test could wait for: `agy`'s ACP lines held while no turn is open.
 */
async function linesRead(): Promise<void> {
  for (let turn = 0; turn < READ_TURNS; turn += 1) {
    await new Promise<void>((resolve: () => void): void => {
      setImmediate(resolve);
    });
  }
}

export { linesRead, WAIT_BOUND_MS, waitUntil };
