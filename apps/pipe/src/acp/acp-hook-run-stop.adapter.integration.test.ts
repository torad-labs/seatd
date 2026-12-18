import { afterAll, beforeAll, expect, test } from "bun:test";
import { waitUntil } from "./_acp-wait.ts";
import { createHookRunner } from "./acp-hook-run.adapter.ts";

/*
 * What a forced end of the session (`stopSync`, as a second signal or the bound on shutdown makes it) does to hooks: it
 * kills the group of a hook still running, and leaves alone a child that a hook which finished left in its own group,
 * as Claude Code does, so a number a finished hook once had is never signalled later.
 */

const ROOT = `/tmp/seatd-acp-hook-stop-${crypto.randomUUID()}`;
const TIMEOUT_MS = 5000;

beforeAll(async () => {
  await Bun.$`mkdir -p ${ROOT}`.quiet();
});

afterAll(async () => {
  await Bun.$`rm -rf ${ROOT}`.quiet();
});

async function beatsIn(path: string): Promise<number> {
  const file = Bun.file(path);
  if (!(await file.exists())) {
    return 0;
  }
  return (await file.text()).length;
}

test("a forced end kills the hook still running and leaves a child a finished hook left in its group", async () => {
  const parentEnv = Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]);
  const runner = createHookRunner({ cwd: ROOT, parentEnv, tempDir: ROOT });
  // The hook exits at once and leaves a child in its group that writes a mark each time it looks about. The child runs
  // only while a file of the test's own exists and the runner's process does, so the test ends it by the file.
  const keep = `${ROOT}/keep`;
  const beats = `${ROOT}/beats`;
  await Bun.write(keep, "");
  try {
    const finished = await runner.run({
      command: `(while [ -e ${keep} ] && kill -0 ${process.pid} 2>/dev/null; do printf x >> ${beats}; sleep 0.05; done) & exit 0`,
      timeoutMs: TIMEOUT_MS,
      stdin: "",
      env: {},
    });
    expect(finished.exitCode).toBe(0);
    const running = runner.run({ command: "sleep 30", timeoutMs: TIMEOUT_MS, stdin: "", env: {} });

    runner.stopSync?.();

    expect((await running).exitCode).not.toBe(0);
    const marksAtStop = await beatsIn(beats);
    await waitUntil(async () => (await beatsIn(beats)) > marksAtStop);
  } finally {
    await Bun.$`rm -f ${keep}`.quiet();
  }
});
