import { expect, test } from "bun:test";
import { createHookRunner } from "./acp-hook-run.adapter.ts";

/*
 * What a real hook prints past the bound the runner keeps: it is drained, not buffered, so a hook that prints a great
 * deal ends with its own exit and the first MiB of its output. What the runner does with an incomplete UTF-8 tail when it
 * stops is held on the drain itself (`acp-hook-capture.adapter.test.ts`): through a real process, whether the hook's
 * last bytes were read before the stop is a race the runner does not promise to win.
 */

const TIMEOUT_MS = 5000;
const MAX_BYTES = 1_048_576;

test("drains hook output past 1 MiB without stack overflow", async () => {
  const parentEnv: Record<string, string> = {};
  parentEnv.PATH = Bun.env.PATH ?? "/usr/bin:/bin";
  const runner = createHookRunner({ cwd: "/tmp", parentEnv, tempDirs: ["/tmp"] });
  const noisy = await runner.run({
    // Offset the output so the cap falls inside one of the later writes.
    command: "printf x; perl -e 'print \"a\" x 4096 for 1..400'",
    timeoutMs: TIMEOUT_MS,
    stdin: "",
    env: {},
  });
  expect(noisy.exitCode).toBe(0);
  expect(noisy.isTimedOut).toBe(false);
  expect(noisy.stdout.length).toBe(MAX_BYTES);
  expect(noisy.stdout).toBe(`x${"a".repeat(MAX_BYTES - 1)}`);
});
