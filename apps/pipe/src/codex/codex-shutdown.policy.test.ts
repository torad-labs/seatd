import { expect, test } from "bun:test";
import { createCodexShutdown } from "./codex-shutdown.policy.ts";

const TERM_EXIT = 143;
const INT_EXIT = 130;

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
  expect(shutdown.signal.aborted).toBe(true);
  expect(isForced).toBe(false);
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
