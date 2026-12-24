import { afterAll, expect, test } from "bun:test";
import { isEndedState } from "@seatd/host/_own-group";
import { ownGroup as ownJob } from "./_acp-job-probe.adapter.ts";
import { ownGroup } from "./_acp-launch-witness-scene.ts";
import { startShell } from "./_acp-owned-groups.ts";
import { type End, endEach, endOwned, type Killer, ownChild, waitFor } from "./_acp-owned-processes.ts";
import { isExitedUnreaped, isOver, KEEPS_AN_EXITED_CHILD, pidSaidBy } from "./_acp-unreaped-processes.ts";

/*
 * How a test ends a process group it owns (`ownGroup`, `_acp-launch-witness-scene.ts`, and the one that ends a product
 * test's jobs, `_acp-job-probe.adapter.ts`), asked of real groups the test itself started. The group is sent SIGKILL
 * while its leader is not known to have ended. A system that refuses the signal has ended nothing by it: the refusal
 * is taken for an end only when the system's own process table shows no process of the group that still runs. That is
 * how macOS answers for a group whose processes are all exiting, or exited and not yet reaped, where Linux takes the
 * signal.
 * A refusal with a process of the group still running is said, never dropped: a process a test could not end is a
 * leak.
 */

afterAll(endOwned);

/** A system that lets no group be signalled, refusing as `kill` does. */
const REFUSES: Killer = {
  kill: (): void => {
    throw Object.assign(new Error("kill() failed: EPERM: Operation not permitted"), { code: "EPERM" });
  },
};

/** A group leader the runtime has not seen end: all a test knows of a child it killed a moment ago. */
function unseen(pid: number): { readonly pid: number; readonly exitCode: null; readonly signalCode: null } {
  return { pid, exitCode: null, signalCode: null };
}

/** A group whose one process has exited and stays unreaped for as long as its keeper runs: the group's number. */
async function exitedGroup(): Promise<{ readonly group: number; end(): void }> {
  const keeper = Bun.spawn(["perl", "-e", KEEPS_AN_EXITED_CHILD], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const end = ownChild(keeper);
  const group = await pidSaidBy(keeper);
  await waitFor(
    () => isExitedUnreaped(group),
    "the child exited and unreaped",
    () => isOver(keeper),
  );
  return { group, end };
}

test("a group whose every process has exited and is not yet reaped is ended with no failure, whatever this system answers its signal with", async () => {
  const { group, end } = await exitedGroup();
  try {
    expect(ownGroup(process, unseen(group))).not.toThrow();
    expect(isExitedUnreaped(group)).toBe(true);
  } finally {
    end();
  }
});

test("a job whose every process has exited and is not yet reaped is ended with no failure too", async () => {
  const { group, end } = await exitedGroup();
  try {
    // A job is known by what its command line names. One that has exited has none, and is listed by its number alone.
    expect(ownJob(group, String(group))).not.toThrow();
    expect(isExitedUnreaped(group)).toBe(true);
  } finally {
    end();
  }
});

test("a process that is still exiting has ended, as one that has exited has, and one in any other state still runs", () => {
  // macOS shows `?E` for a killed process that is still giving its memory back, and already refuses its group a signal.
  expect(["Z", "Z+", "?E", "?Es"].filter((state) => !isEndedState(state))).toEqual([]);
  expect(["S", "Ss+", "R+", "T", "U", "D", "I<"].filter(isEndedState)).toEqual([]);
});

test("a group the system will not let be signalled, in which no process still runs, is taken as ended", async () => {
  const { group, end } = await exitedGroup();
  try {
    expect(ownGroup(REFUSES, unseen(group))).not.toThrow();
  } finally {
    end();
  }
});

test("a group the system will not let be signalled, in which a process still runs, is not taken as ended: the refusal is said", () => {
  const ends: End[] = [];
  const child = startShell(ends, ["sleep", "600"], { env: Bun.env });
  try {
    expect(ownGroup(REFUSES, child)).toThrow("EPERM");
    expect(child.exitCode).toBeNull();
  } finally {
    endEach(ends);
  }
});
