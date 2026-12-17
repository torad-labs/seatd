import { afterAll, expect, test } from "bun:test";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import { createHookRunner } from "./acp-hook-run.adapter.ts";

/*
 * What a hook printed is kept whole when the run stops, and no clock decides whether the print or the stop came first:
 * the stop is the session's end, sent only once the hook has said its print was written. Real shells and perl.
 */

afterAll(endOwned);

const TIMEOUT_MS = 5000;
/** A hook timeout the test never reaches: the session's end ends the hook first, whatever the machine's speed. */
const NEVER_MS = 600_000;
const MAX_BYTES = 1_048_576;

test("drains hook output past 1 MiB without stack overflow and flushes incomplete UTF-8 synchronously on stop", async () => {
  const folder = `/tmp/seatd-acp-hook-output-${crypto.randomUUID()}`;
  const endFolder = ownFolder(folder);
  const parentEnv: Record<string, string> = {};
  parentEnv.PATH = Bun.env.PATH ?? "/usr/bin:/bin";
  const runner = createHookRunner({ cwd: folder, parentEnv, tempDir: folder });
  try {
    const noisy = await runner.run({
      command: "perl -e 'print \"a\" x 4096 for 1..400'",
      timeoutMs: TIMEOUT_MS,
      stdin: "",
      env: {},
    });
    expect(noisy.exitCode).toBe(0);
    expect(noisy.isTimedOut).toBe(false);
    expect(noisy.stdout.length).toBe(MAX_BYTES);

    // The hook makes a file once its print is written to the pipe (autoflush), and the session ends only then.
    const printed = `${folder}/printed`;
    const ending = new AbortController();
    const running = runner.run({
      command: `perl -e 'STDOUT->autoflush(1); print "ok\\xf0\\x9f"; open(my $m, ">", "${printed}"); close $m; sleep 30'`,
      timeoutMs: NEVER_MS,
      stdin: "",
      env: {},
      signal: ending.signal,
    });
    try {
      await waitUntil(() => Bun.file(printed).exists(), `the hook's print, noted in ${printed}`);
    } finally {
      ending.abort();
    }
    const partialUtf8 = await running;
    expect(partialUtf8.isTimedOut).toBe(true);
    expect(partialUtf8.stdout).toBe("ok\uFFFD");
  } finally {
    endFolder();
  }
});
