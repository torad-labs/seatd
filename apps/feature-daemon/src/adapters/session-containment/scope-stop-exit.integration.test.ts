import { expect, setDefaultTimeout, test } from "bun:test";
import { hostFacts } from "./_session-worlds.ts";

/*
 * A daemon that exits while a stop has a seat frozen, between the freeze and the kill, leaves none of the seat's
 * processes behind: what a stop freezes is held, and the hold kills it as the daemon leaves. The daemon is a program of
 * its own (_stop-exit-program.ts) that exits on the turn of its loop after its stop's first freeze.
 */

/** A stop waits out its timeout before it freezes, on a loaded host. */
const STOP_EXIT_TEST_MS = 30_000;
/** The program's exit when its stop froze something before it left. */
const FROZE_EXIT = 3;
/** How long a killed process may take to be reaped, and how often it is looked for. */
const GONE_WAIT_MS = 3000;
const GONE_POLL_MS = 25;

setDefaultTimeout(STOP_EXIT_TEST_MS);

/** The pids the program wrote: its seat's leader and the leader's child. */
interface SeatPids {
  readonly leader: number;
  readonly child: number;
}

/** Whether `pid` is gone, waiting a short while for it to be reaped. */
async function isGone(pid: number): Promise<boolean> {
  const deadline = performance.now() + GONE_WAIT_MS;
  while (hostFacts.fact(pid).kind === "known") {
    if (performance.now() > deadline) {
      return false;
    }
    await Bun.sleep(GONE_POLL_MS);
  }
  return true;
}

function killQuietly(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1) {
    return;
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) {
      throw error;
    }
    // Gone already.
  }
}

test("a daemon that exits while its stop has a seat frozen leaves none of the seat's processes", async () => {
  const program = Bun.spawn(
    [process.execPath, Bun.fileURLToPath(new URL("./_stop-exit-program.ts", import.meta.url))],
    { stdin: "ignore", stdout: "pipe", stderr: "inherit" },
  );
  const written = await new Response(program.stdout).text();
  const pids: SeatPids = JSON.parse(written.split("\n")[0] ?? "{}");
  try {
    const exitCode = await program.exited;
    const gone = [await isGone(pids.leader), await isGone(pids.child)];
    expect({ exitCode, gone }).toEqual({ exitCode: FROZE_EXIT, gone: [true, true] });
  } finally {
    killQuietly(pids.leader);
    killQuietly(pids.child);
  }
});
