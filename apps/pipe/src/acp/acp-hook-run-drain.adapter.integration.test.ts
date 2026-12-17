import { expect, test } from "bun:test";
import { WAIT_BOUND_MS, waitUntil } from "./_acp-wait.ts";
import { errorCode } from "./acp-error.policy.ts";
import { createHookRunner } from "./acp-hook-run.adapter.ts";

/*
 * The moment after a hook's shell exits, while the run still waits out the drain grace for the output a child of it
 * holds: a session that ends then kills the children the hook left in its group, its shell already reaped, as it
 * does while the shell runs. Real shells, and the test asks the system itself whether a process is there.
 */

const TIMEOUT_MS = 5000;

/** Waits until the file at `path` stands, as long as the test's other waits. */
async function untilWritten(path: string): Promise<void> {
  const until = Date.now() + WAIT_BOUND_MS;
  while (!(await Bun.file(path).exists())) {
    if (Date.now() > until) {
      throw new Error(`never saw ${path} written within ${WAIT_BOUND_MS} ms`);
    }
    await Bun.sleep(1);
  }
}

/** Whether the system has a process of the pid, living or exited and not yet reaped. */
function isHeld(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    if (errorCode(error) === "ESRCH") {
      return false;
    }
    throw error;
  }
}

/** The state `ps` gives for a pid: empty when no process has it, `Z…` for one exited and not yet reaped. */
function stateOf(pid: number): string {
  const listed = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return listed.stdout.toString().trim();
}

function isRunning(pid: number): boolean {
  const state = stateOf(pid);
  return state.length > 0 && !state.startsWith("Z");
}

test("the session's end just after the hook's shell exited and was reaped kills the child it left in its group", async () => {
  const folder = `/tmp/seatd-acp-hook-drain-${crypto.randomUUID()}`;
  await Bun.$`mkdir -p ${folder}`.quiet();
  const pids = `${folder}/pids`;
  const parentEnv: Record<string, string> = {};
  parentEnv.PATH = Bun.env.PATH ?? "/usr/bin:/bin";
  const runner = createHookRunner({ cwd: folder, parentEnv, tempDir: folder });
  const ending = new AbortController();
  // The child keeps the hook's output open, so the run waits out its drain grace once the shell has exited.
  const command = `sleep 600 & echo "$$ $!" > ${pids}.tmp && mv ${pids}.tmp ${pids}; exit 0`;
  const running = runner.run({ command, timeoutMs: TIMEOUT_MS, stdin: "", env: {}, signal: ending.signal });
  let left = 0;
  try {
    await untilWritten(pids);
    const [shell = 0, child = 0] = (await Bun.file(pids).text()).trim().split(" ").map(Number);
    left = child;
    await waitUntil(() => !isHeld(shell), `the hook's shell ${shell} reaped`);
    ending.abort();
    await running;
    await waitUntil(() => !isRunning(left), `the child ${left} the hook left in its group ended`);
    expect(isRunning(left)).toBe(false);
  } finally {
    if (left > 0 && isRunning(left)) {
      process.kill(left, "SIGKILL");
    }
    await Bun.$`rm -rf ${folder}`.quiet();
  }
});
