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
/** Long enough that a hook which holds on is not ended by its timeout while the test looks. */
const HOLD_TIMEOUT_MS = 30_000;
/** What the hook that holds on exits with when it is told to stop, and with nothing else. */
const TOLD_EXIT = 7;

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
  const runner = createHookRunner({ cwd: ROOT, parentEnv, tempDirs: [ROOT] });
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

test("a hook told that what it holds for is over is told to stop with all it started, and ends by itself", async () => {
  const parentEnv = Object.fromEntries([["PATH", Bun.env.PATH ?? "/usr/bin:/bin"]]);
  const runner = createHookRunner({ cwd: ROOT, parentEnv, tempDirs: [ROOT] });
  const ready = `${ROOT}/ready-over`;
  const told = `${ROOT}/told-over`;
  const over = new AbortController();
  // The hook's own program holds on under the shell the runner starts, as a board does that waits for an answer: the
  // shell hands no signal on, so the program hears of the end only if the whole group is told.
  const program = `trap ': > ${told}; exit ${TOLD_EXIT}' TERM; echo \\$\\$ > ${ready}; while :; do sleep 0.05; done`;
  const running = runner.run({
    command: `sh -c "${program}"; exit $?`,
    timeoutMs: HOLD_TIMEOUT_MS,
    stdin: "",
    env: {},
    until: over.signal,
  });
  // Its pid, once the shell has written the whole line.
  await waitUntil(() => Bun.file(ready).size > 1);
  const programPid = (await Bun.file(ready).text()).trim();

  over.abort();

  // It was told, the run ended well inside its timeout without being killed, and the program is gone.
  const outcome = await running;
  expect(outcome.isTimedOut).toBe(false);
  await waitUntil(() => Bun.file(told).exists());
  await waitUntil(async () => (await Bun.$`kill -0 ${programPid}`.nothrow().quiet()).exitCode !== 0);
});
