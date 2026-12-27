/**
 * Starts `work` and leaves it running, for a test that asserts on what stands while the work is
 * still pending. A rejection is not swallowed: it is thrown out of the handler, so it surfaces as the
 * unhandled rejection it would be if nothing had been attached.
 */
export function startUnawaited(work: Promise<unknown>): void {
  work.then(
    () => undefined,
    (error: unknown) => {
      throw error;
    },
  );
}
