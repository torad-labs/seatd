import { isGroupNumber } from "./kill-answers.ts";

/*
 * How a test signals a process group it started, on Linux and macOS alike. macOS refuses a signal to a group whose
 * processes have all exited and are not yet reaped (`EPERM`), as a group killed a moment ago is, where Linux takes it.
 * It gives the same answer for a group with a process of somebody else's, so what the refusal means is read from the
 * system's process table.
 */

const EXITED_STATE = /^Z/u;
const BLANKS = /\s+/u;

/** What sends a test's signals: its own `process`, or a stand-in that answers as a system would. */
interface Killer {
  kill(pid: number, signal: string): void;
}

function codeOf(error: unknown): string | undefined {
  if (error instanceof Error && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/**
 * Whether the system's process table, read whole, shows no process of the group that still runs: every process it
 * lists for the group has exited and waits to be reaped, or it lists none. A table that could not be read shows
 * nothing, and is no answer.
 */
function hasNoneRunning(pgid: number): boolean {
  const listed = Bun.spawnSync(["ps", "-A", "-o", "pgid=", "-o", "stat="], {
    stdout: "pipe",
    stderr: "ignore",
  });
  if (listed.exitCode !== 0) {
    return false;
  }
  return listed.stdout
    .toString()
    .split("\n")
    .map((line) => line.trim().split(BLANKS))
    .filter(([group]) => group === String(pgid))
    .every(([, state]) => EXITED_STATE.test(state ?? ""));
}

/**
 * Sends `signal` to every process of the group. A group that has ended needs none: the system has no such group
 * (`ESRCH`), or refuses the signal (`EPERM`) while no process of the group still runs. Any other failure, and that
 * refusal with a process of the group still running, is thrown as it came, since a process a test could not end is a
 * leak. The number may be one another process wrote, and group 1 is every process this user may signal: it is refused.
 */
function signalOwnGroup(host: Killer, pgid: number, signal: string): void {
  if (!isGroupNumber(pgid)) {
    throw new Error(`no test started a process group ${pgid}`);
  }
  try {
    host.kill(-pgid, signal);
  } catch (error: unknown) {
    const code = codeOf(error);
    if (code !== "ESRCH" && !(code === "EPERM" && hasNoneRunning(pgid))) {
      throw error;
    }
  }
}

export { hasNoneRunning, signalOwnGroup };
