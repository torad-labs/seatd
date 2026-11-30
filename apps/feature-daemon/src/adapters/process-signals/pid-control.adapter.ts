import type { ProcessFacts } from "@seatd/host/process-facts.port";
import type { SeatSignal } from "#features/seats/seat.types.ts";
import type { PidControl, PidIdentity } from "#features/seats/seat-pipe.port.ts";

/** The `code` of a system error such as `ESRCH`, when it has one. */
function codeOf(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error && typeof error.code === "string") {
    return error.code;
  }
  return undefined;
}

/** Whether this user may signal the pid: signal 0 checks it without sending anything. */
function isSignallable(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = codeOf(error);
    if (code === "ESRCH" || code === "EPERM") {
      return false;
    }
    throw error;
  }
}

/** The process's start identity, when this user may signal it and the host says it lives. */
function startOf(facts: ProcessFacts, pid: number): string | undefined {
  if (!isSignallable(pid)) {
    return undefined;
  }
  const read = facts.fact(pid);
  if (read.kind !== "known") {
    return undefined;
  }
  return read.value.start;
}

const MAX_POSIX_PID = 2_147_483_647;

/** Whether the process with `pid` still exists: invalid PIDs and `ESRCH` are dead; success or `EPERM` proves alive. */
export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0 || pid > MAX_POSIX_PID) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return codeOf(error) === "EPERM";
  }
}

/**
 * Signals and liveness for a pipe seat's process by its pid, over `process.kill` and the host's process facts (32-pipe-seats.md). No
 * terminal holds such a process, so its pid is the daemon's only handle on it, bound to its start: a pid the host
 * gave another process once the seat's ended is never signalled. A pid that is gone is not an error: the seat's
 * exit reaches it another way.
 */
export function createPidControl(deps: { readonly facts: ProcessFacts }): PidControl {
  return {
    startOf: (pid: number): Promise<string | undefined> => Promise.resolve(startOf(deps.facts, pid)),
    signal: (target: PidIdentity, signal: SeatSignal): Promise<void> => {
      if (startOf(deps.facts, target.pid) !== target.start) {
        return Promise.resolve();
      }
      try {
        process.kill(target.pid, signal);
      } catch (error) {
        if (codeOf(error) !== "ESRCH") {
          return Promise.reject(error);
        }
      }
      return Promise.resolve();
    },
  };
}
