import type { ProcessGroup } from "@seatd/host/process-signals.port";
import type { ProcessStart } from "@seatd/host/process-start";
import { hostSignals } from "../composition/platform.ts";
import type { Killer } from "./_acp-owned-processes.ts";
import { hasNoneRunning } from "./_acp-unreaped-processes.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * How a test ends a process group it started: by KILL, since what a scene leaves in a group (a loop that says each stop
 * signal it is sent) goes on after TERM. The group is the test's own through its leader, which the test either
 * started (a child, `detached`) or read the life of (its pid and start, `start`).
 *
 * A leader the runtime has not seen end names its group by its number: the system gives that number to no other
 * process while the leader is there. After the leader has ended, whatever it left in the group still holds the number,
 * and the group is reached through any live member of it, never by the number alone: seatd's own rule for a
 * group (`signalGroup`, `process-signals.port.ts`) answers `gone` once another life holds the number, so a number
 * given to a stranger after the whole group ended is never signalled.
 */

/** A group's leader as its end reads it: its pid, whether the runtime has seen it end, and the life it read. */
interface Leader {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: number | NodeJS.Signals | null;
  /** The start the host gave the leader's life, for a leader that is no child of the test's own. */
  readonly start?: ProcessStart | undefined;
}

function hasEnded(leader: Pick<Leader, "exitCode" | "signalCode">): boolean {
  return leader.exitCode !== null || leader.signalCode !== null;
}

/**
 * Whether a signal a group would not take leaves nothing of the group to end. No such group (`ESRCH`) is a job that
 * already ended whole. A group the system will not let be signalled (`EPERM`) is one only when the process table
 * shows no process of it that still runs: macOS refuses a signal to a group whose processes have all exited and are
 * not yet reaped, as a leader killed a moment ago is before the runtime has seen it end, where Linux takes the
 * signal. Any other failure, and that refusal with a process of the group still running, is a group not ended: it is
 * thrown as it came, since a process a test could not end is a leak.
 */
function isNothingLeftToEnd(error: unknown, pgid: number): boolean {
  const code = errorCode(error);
  return code === "ESRCH" || (code === "EPERM" && hasNoneRunning(pgid));
}

/** Signals the group a running leader of the test's own leads. */
function endLedGroup(host: Killer, leader: Leader): void {
  try {
    host.kill(-leader.pid, "SIGKILL");
  } catch (error: unknown) {
    if (!isNothingLeftToEnd(error, leader.pid)) {
      throw error;
    }
  }
}

/** What is known of a group's leader: the life it was read as, or the child the test started. */
function groupOf(leader: Leader): ProcessGroup {
  if (leader.start === undefined) {
    return { pgid: leader.pid, leader: { kind: "child", isReaped: hasEnded(leader) } };
  }
  return { pgid: leader.pid, leader: { kind: "life", start: leader.start } };
}

/** Signals what a leader that has ended, or that the test knows by its life, left in its group. */
function endLeftGroup(leader: Leader): void {
  const delivery = hostSignals().signalGroup(groupOf(leader), "SIGKILL");
  if (delivery === "refused" && hasNoneRunning(leader.pid)) {
    return;
  }
  if (delivery === "refused" || delivery === "unknown") {
    throw new Error(`the process group ${leader.pid} could not be ended: the host said ${delivery}`);
  }
}

/** Ends the whole group `leader` leads, whoever of it still runs, with nothing signalled once none does. */
function endGroup(host: Killer, leader: Leader): void {
  if (leader.start === undefined && !hasEnded(leader)) {
    endLedGroup(host, leader);
    return;
  }
  endLeftGroup(leader);
}

export type { Leader };
export { endGroup, endLeftGroup };
