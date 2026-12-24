import { isGroupNumber } from "./kill-answers.ts";

/*
 * How a test signals a process group it started, on Linux and macOS alike, and which processes it takes as ended. Once
 * every process of a group has begun to exit, and until the last is reaped, macOS refuses the group a signal (`EPERM`)
 * where Linux takes it: a cleanup meets that in a group killed a moment ago. macOS answers the same for a group with a
 * process of somebody else's, so what the refusal means is read from the system's process table.
 */

/** Exited and not yet reaped (`Z`), or, as macOS alone says after the first letter, still exiting (`E`). */
const ENDED_STATE = /^Z|E/u;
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
 * Whether `state`, as `ps -o stat=` gives it, is of a process that has ended: it runs nothing more. One still exiting
 * may hold its files and pipes open, so a wait for those to close waits until the process has exited instead.
 */
function isEndedState(state: string): boolean {
  return ENDED_STATE.test(state);
}

/**
 * Whether the system's process table, read whole, shows no process of the group that still runs: every process it
 * lists for the group has ended, or it lists none. A table that could not be read shows nothing, and is no answer.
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
    .every(([, state]) => isEndedState(state ?? ""));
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

export { hasNoneRunning, isEndedState, signalOwnGroup };
