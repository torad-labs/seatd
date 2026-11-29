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

export { WAIT_BOUND_MS, waitUntil };
