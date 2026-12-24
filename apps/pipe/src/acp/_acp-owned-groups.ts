import { hasNoneRunning, signalOwnGroup } from "@seatd/host/_own-group";
import type { ProcessGroup } from "@seatd/host/process-signals.port";
import type { ProcessStart } from "@seatd/host/process-start";
import { hostSignals } from "../composition/platform.ts";
import { type End, endEach, type Killer, own, ownChild } from "./_acp-owned-processes.ts";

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
    signalOwnGroup(host, leader.pid, "SIGKILL");
    return;
  }
  endLeftGroup(leader);
}

/** A command started as `agy` starts one: its output read, nothing written to it. */
type Shell = Bun.Subprocess<"ignore", "pipe", "pipe">;

/** The environment and shape of a shell: `isUngrouped` starts it in the runner's own group, which it then does not lead. */
interface ShellOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly isUngrouped?: boolean | undefined;
}

/**
 * Starts `argv` as `agy` starts a command, leading a group of its own, and registers it in the same statement: ended
 * with the test, the group first and the shell after, so that whatever the command left in the background goes with
 * it. `ends` is the scene's own list, for the end it returns to be run by the scene's close (and by the file's, when a
 * timed-out test never reached it). A shell started in the runner's group leads none, and only the shell is ended.
 */
function startShell(ends: End[], argv: readonly string[], options: ShellOptions): Shell {
  const isLeader = options.isUngrouped !== true;
  const child = Bun.spawn([...argv], {
    env: { ...options.env },
    detached: isLeader,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const endChild = ownChild(child);
  if (!isLeader) {
    ends.push(endChild);
    return child;
  }
  const endLed = own(() => endLeftGroup(child));
  ends.push((): void => endEach([endChild, endLed]));
  return child;
}

export type { Leader, Shell };
export { endGroup, endLeftGroup, startShell };
