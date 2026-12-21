/*
 * A holder outlives the process that started it by design, so a test run that ends before the holder's own cleanup
 * runs would leave it running, a child of nothing. A test's cleanup can be skipped: Bun skips the cleanups registered
 * after one that fails, a suite's holder started in `beforeAll` has no test to end with, and a test run emits no
 * `exit` to end children at. So each holder gets a reaper: a shell whose stdin this process holds open. Once this
 * process has gone, the pipe closes and the reaper ends the holder if it is still the same process. The holder's
 * start, read while it is still this process's child and so cannot yet be another process, tells it apart from a
 * later process given its pid: the kernel's own start tick where `/proc` shows one, which no step of the clock
 * moves, and the start `ps` shows elsewhere. The reaper leads a session of its own, so a signal sent to the run's
 * whole group leaves it to do its work. When the holder ends first, its reaper is let go and ends nothing.
 */

/**
 * Seconds the reaper gives the holder to end on SIGTERM before it kills it. A holder stopping ends its terminals
 * first and may take fourteen seconds over it (`HOLDER_STOP_BUDGET_MS` in the holder's stop service); killed sooner,
 * it would leave a terminal that ignores the hang-up running with no holder. The reaper waits by the clock, so a
 * loaded machine, where each look costs more than the pause between them, does not cut the wait short.
 */
const KILL_AFTER_SECONDS = 16;

/** A shell function printing the start of the process `$pid`, and nothing when no process has it. */
const SHOWN = `shown() {
  if [ -r "/proc/$pid/stat" ]; then sed 's/.*) //' "/proc/$pid/stat" 2>/dev/null | cut -d' ' -f20
  else ps -o lstart= -p "$pid" 2>/dev/null | sed 's/[[:space:]]*$//'
  fi
}`;

const REAPER = `pid=$1
start=$2
${SHOWN}
cat >/dev/null
same() { now=$(shown); [ -n "$now" ] && [ "$now" = "$start" ]; }
same || exit 0
kill -TERM "$pid" 2>/dev/null
deadline=$(($(date +%s) + ${KILL_AFTER_SECONDS}))
while same && [ "$(date +%s)" -lt "$deadline" ]; do sleep 0.1; done
same && kill -KILL "$pid" 2>/dev/null
exit 0`;

/** The start the host shows for `pid`, as the reaper will read it; empty when no process has it. */
function startShown(pid: number): string {
  const shown = Bun.spawnSync(["/bin/sh", "-c", `pid=$1\n${SHOWN}\nshown`, "start", String(pid)], {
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

/** Starts the reaper for a holder still running, and answers none for a holder already gone. */
function startReaper(holder: Bun.Subprocess): Bun.Subprocess<"pipe", "ignore", "ignore"> | undefined {
  const start = startShown(holder.pid);
  if (start.length === 0) {
    // A holder that crashed on start may already be gone, and its own failure is what the caller should hear.
    if (holder.exitCode !== null || holder.signalCode !== null) {
      return undefined;
    }
    throw new Error("the host showed no start for the holder");
  }
  return Bun.spawn(["/bin/sh", "-c", REAPER, "reaper", String(holder.pid), start], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
    detached: true,
  });
}

/**
 * Starts the reaper for `holder`, and lets it go once the holder has ended. A holder that has ended already needs
 * none; one that cannot be given a reaper is ended here and the caller told, so it is never left with no owner.
 */
export function reapWithThisRun(holder: Bun.Subprocess): void {
  if (holder.exitCode !== null || holder.signalCode !== null) {
    return;
  }
  let reaper: Bun.Subprocess<"pipe", "ignore", "ignore"> | undefined;
  try {
    reaper = startReaper(holder);
  } catch (error: unknown) {
    holder.kill("SIGKILL");
    throw new Error(`the holder could not be given a reaper, so the holder was ended: ${String(error)}`, {
      cause: error,
    });
  }
  if (reaper === undefined) {
    return;
  }
  reaper.unref();
  letGoOnceEnded(holder.exited, reaper).catch((error: unknown): void => {
    process.stderr.write(`a holder's reaper could not be let go: ${String(error)}\n`);
  });
}
