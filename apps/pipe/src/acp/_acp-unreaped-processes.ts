import type { Killer } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * What the tests of a process that has exited and is not yet reaped ask of the system about it. A test starts a
 * program of its own that leaves one child so, and reads the child's state from `ps` or asks the system itself,
 * never what is under test.
 */

const EXITED_STATE = /^Z/u;
const BLANKS = /\s+/u;

/**
 * A program that starts one child in a process group of the child's own, waits for that child to have exited, says
 * its pid, and then stays without ever reaping it: the child is left exited and unreaped for as long as this runs.
 */
const KEEPS_AN_EXITED_CHILD = [
  "pipe(my $r, my $w) or die;",
  "my $pid = fork();",
  "die unless defined $pid;",
  "if ($pid == 0) { close $r; setpgrp(0, 0); exit 0 }",
  "close $w;",
  // The child held the other end: this reads its end once the child has gone.
  "sysread($r, my $gone, 1);",
  "$| = 1;",
  'print "$pid\\n";',
  "sleep 600;",
].join(" ");

/** A child whose first line of output is read as a pid. */
type Saying = Bun.Subprocess<"ignore", "pipe", "ignore">;

/** The state `ps` gives for a pid; nothing when no process has it. */
function stateOf(pid: number): string {
  const listed = Bun.spawnSync(["ps", "-o", "stat=", "-p", String(pid)], {
    stdout: "pipe",
    stderr: "ignore",
  });
  return listed.stdout.toString().trim();
}

/** Whether the process of this pid has exited and waits to be reaped, as the system says. */
function isExitedUnreaped(pid: number): boolean {
  return EXITED_STATE.test(stateOf(pid));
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
 * Whether the system still has a process group of this number, asked with a signal that is none. It has none only
 * when it says so (`ESRCH`). A group whose processes have all exited and are not yet reaped is one it still has:
 * Linux takes the signal for it, and macOS refuses it (`EPERM`). Any other answer is thrown as it came.
 */
function isGroupHeld(host: Killer, pgid: number): boolean {
  try {
    host.kill(-pgid, 0);
  } catch (error: unknown) {
    const code = errorCode(error);
    if (code === "ESRCH") {
      return false;
    }
    if (code !== "EPERM") {
      throw error;
    }
  }
  return true;
}

/**
 * Waits until the system has no process group of this number: every process of it has exited and been reaped. Its
 * leader's exit is not that: once the leader is reaped, another process of the group may still be dying. The test
 * passes its own `process` as `host`, as it does to end the group (`ownGroup`).
 */
async function untilGroupGone(host: Killer, pgid: number): Promise<void> {
  await waitUntil(() => !isGroupHeld(host, pgid), `process group ${pgid} gone`);
}

/** Whether a child the test started has ended, so that nothing it was to do will happen any more. */
function isOver(child: Saying): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

/** The first line a child prints, as a pid. */
async function pidSaidBy(child: Saying): Promise<number> {
  const reader = child.stdout.getReader();
  const decoder = new TextDecoder();
  let text = "";
  try {
    while (!text.includes("\n")) {
      const chunk = await reader.read();
      if (chunk.done) {
        throw new Error("the program ended before it said its child's pid");
      }
      text += decoder.decode(chunk.value, { stream: true });
    }
  } finally {
    reader.releaseLock();
  }
  const pid = Number(text.trim());
  if (!Number.isSafeInteger(pid) || pid <= 1) {
    throw new Error(`the program said no pid: ${text}`);
  }
  return pid;
}

export {
  hasNoneRunning,
  isExitedUnreaped,
  isOver,
  KEEPS_AN_EXITED_CHILD,
  pidSaidBy,
  stateOf,
  untilGroupGone,
};
