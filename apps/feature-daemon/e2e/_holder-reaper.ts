/*
 * A holder outlives the process that started it by design, so a test run that ends before the holder's own cleanup
 * runs would leave it running, a child of nothing. A test's cleanup can be skipped: Bun skips the cleanups registered
 * after one that fails, a suite's holder started in `beforeAll` has no test to end with, and a test run emits no
 * `exit` to end children at. So each holder gets a reaper: a shell whose stdin this process holds open. Once this
 * process has gone, the pipe closes and the reaper ends the holder if it is still the same process. The holder's
 * start, read while it is still this process's child and so cannot yet be another process, tells it apart from a
 * later process given its pid; `ps` shows a start to the second. When the holder ends first, its reaper is let go and
 * ends nothing.
 */

const REAPER = `pid=$1
start=$2
cat >/dev/null
same() { now=$(ps -o lstart= -p "$pid" 2>/dev/null | sed 's/[[:space:]]*$//'); [ -n "$now" ] && [ "$now" = "$start" ]; }
same || exit 0
kill -TERM "$pid" 2>/dev/null
tries=0
while same && [ "$tries" -lt 20 ]; do sleep 0.1; tries=$((tries + 1)); done
same && kill -KILL "$pid" 2>/dev/null
exit 0`;

/** The start `ps` shows for `pid`, empty when no process has it. */
function startShown(pid: number): string {
  const shown = Bun.spawnSync(["ps", "-o", "lstart=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return shown.stdout.toString().trimEnd();
}

/** Once the holder has ended, closes its reaper's stdin, which lets the reaper go without its ending anything. */
async function letGoOnceEnded(
  exited: Promise<number>,
  reaper: { readonly stdin: Bun.FileSink },
): Promise<void> {
  await exited;
  await reaper.stdin.end();
}

/**
 * Starts the reaper for `holder`, and lets it go once the holder has ended. A holder that has ended already needs
 * none; one whose reaper cannot start is ended here, so it is never left with no owner.
 */
export function reapWithThisRun(holder: Bun.Subprocess): void {
  const start = startShown(holder.pid);
  if (holder.exitCode !== null || holder.signalCode !== null || start.length === 0) {
    return;
  }
  let reaper: Bun.Subprocess<"pipe", "ignore", "ignore">;
  try {
    reaper = Bun.spawn(["/bin/sh", "-c", REAPER, "reaper", String(holder.pid), start], {
      stdin: "pipe",
      stdout: "ignore",
      stderr: "ignore",
    });
  } catch (error: unknown) {
    holder.kill("SIGKILL");
    throw new Error(`the holder's reaper did not start, so the holder was ended: ${String(error)}`, {
      cause: error,
    });
  }
  reaper.unref();
  letGoOnceEnded(holder.exited, reaper).catch((error: unknown): void => {
    process.stderr.write(`a holder's reaper could not be let go: ${String(error)}\n`);
  });
}
