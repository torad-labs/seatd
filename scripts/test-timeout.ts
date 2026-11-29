// How long a test may run before Bun calls it hung.

/**
 * Each test's limit, 30 s rather than Bun's default 5 s. This machine runs 40 to 50 seats, and at its usual load,
 * near 145, a test that starts processes took past 5 s: three checks in a row each lost a different one. The limit
 * is there to catch a test that hangs, so it is set for that load. The check gives it to every test it runs, and
 * each scripts suite sets it for a run of its own.
 */
export const TEST_TIMEOUT_MS = 30_000;
