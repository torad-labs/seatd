import { expect, test } from "bun:test";
import { CODEX_SHUTDOWN_GRACE_MS, createCodexShutdown } from "./codex-shutdown.policy.ts";

const TERM_EXIT = 143;
const INT_EXIT = 130;

test("the signal starts a grace period and reaching its injected deadline forces cleanup", async () => {
  const armed = Promise.withResolvers<() => void>();
  let elapsedMs = 0;
  let isClean = false;
  using shutdown = createCodexShutdown({
    schedule(ms: number, expire: () => void): () => void {
      elapsedMs = ms;
      armed.resolve(expire);
      return () => undefined;
    },
    force(): Promise<void> {
      isClean = true;
      return Promise.resolve();
    },
  });
  shutdown.begin(TERM_EXIT);
  expect(shutdown.signal.aborted).toBe(true);
  expect(shutdown.exitCode()).toBe(TERM_EXIT);
  expect(elapsedMs).toBe(CODEX_SHUTDOWN_GRACE_MS);
  expect(isClean).toBe(false);
  const onDeadline = await armed.promise;
  onDeadline();
  await shutdown.forced;
  expect(isClean).toBe(true);
});

test("a second signal skips the clock but still waits for cleanup and keeps the first signal's exit code", async () => {
  const cleaned = Promise.withResolvers<void>();
  let isForced = false;
  let isTimerCancelled = false;
  using shutdown = createCodexShutdown({
    schedule(): () => void {
      return (): void => {
        isTimerCancelled = true;
      };
    },
    force(): Promise<void> {
      isForced = true;
      return cleaned.promise;
    },
  });
  shutdown.begin(TERM_EXIT);
  shutdown.begin(INT_EXIT);
  expect(isForced).toBe(true);
  expect(isTimerCancelled).toBe(true);
  expect(shutdown.exitCode()).toBe(TERM_EXIT);
  let hasExited = false;
  const complete = shutdown.forced.then((): void => {
    hasExited = true;
  });
  await Promise.resolve();
  expect(hasExited).toBe(false);
  cleaned.resolve();
  await complete;
  expect(hasExited).toBe(true);
});
