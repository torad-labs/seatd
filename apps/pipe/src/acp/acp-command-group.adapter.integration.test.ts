import { afterAll, expect, test } from "bun:test";
import type { ProcessFacts } from "@seatd/host/process-facts.port";
import { hostProcesses } from "../composition/platform.ts";
import { endOwned, ownChild, waitFor } from "./_acp-owned-processes.ts";
import { isExitedUnreaped, isOver, pidSaidBy, stateOf } from "./_acp-unreaped-processes.ts";
import {
  groupReadsOfOnePass,
  groupStateFrom,
  groupStateOf,
  isMemberSeenRunning,
} from "./acp-command-group.adapter.ts";

/*
 * What is said of a process group, asked of the system about real groups the test itself started. A group is called
 * gone only once the system has no group of its number. One whose processes have all exited and wait to be reaped is
 * a group the system still has, however often it is asked, and is gone only when they have been reaped. A process
 * of a group is said to run only while one does; seeing none never says the group has ended. What state a process is
 * in is read from `ps`, and never from what is under test.
 */

afterAll(endOwned);

const QUIET = { stdin: "ignore", stdout: "ignore", stderr: "ignore" } as const;
const ASKED_AGAIN = 3;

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

/** The host's own process reads, which every platform seatd runs on has. */
function hostReads(): ProcessFacts {
  const facts = hostProcesses();
  if (facts === undefined) {
    throw new Error("this platform has no process reads");
  }
  return facts;
}

test("a group with a process that runs is known, and gone once that process has ended and been reaped", async () => {
  const child = Bun.spawn(["sleep", "600"], { ...QUIET, detached: true });
  const end = ownChild(child);
  try {
    const pass = groupReadsOfOnePass();
    expect(await groupStateOf(child.pid)).toBe("known");
    expect(await groupStateFrom(child.pid, pass)).toBe("known");
    expect(isMemberSeenRunning(hostReads(), child.pid)).toBe(true);
    child.kill("SIGKILL");
    await child.exited;
    expect(await groupStateOf(child.pid)).toBe("gone");
    expect(isMemberSeenRunning(hostReads(), child.pid)).toBe(false);
    // The pass made while it ran is asked again, and answers for now: nothing it said before is kept.
    expect(await groupStateFrom(child.pid, pass)).toBe("gone");
  } finally {
    end();
  }
});

test("a group whose every process has exited and is not yet reaped is known however often it is asked, and gone once reaped", async () => {
  const keeper = Bun.spawn(["perl", "-e", KEEPS_AN_EXITED_CHILD], {
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const end = ownChild(keeper);
  try {
    const group = await pidSaidBy(keeper);
    await waitFor(
      () => isExitedUnreaped(group),
      "the child exited and unreaped",
      () => isOver(keeper),
    );
    const pass = groupReadsOfOnePass();
    for (let asked = 0; asked < ASKED_AGAIN; asked += 1) {
      // No process of the group runs, and the same is seen each time: that is still not the group's end.
      expect(isExitedUnreaped(group)).toBe(true);
      expect(await groupStateOf(group)).toBe("known");
      expect(await groupStateFrom(group, pass)).toBe("known");
      // None of it is seen running, which is true and is not what says a group is gone.
      expect(isMemberSeenRunning(hostReads(), group)).toBe(false);
    }
    // With its parent gone the system reaps the child, and only then has no group of the number.
    keeper.kill("SIGKILL");
    await keeper.exited;
    await waitFor(
      async () => (await groupStateOf(group)) === "gone",
      "the group gone once its last process was reaped",
      () => false,
    );
    expect(stateOf(group)).toBe("");
    expect(await groupStateFrom(group, pass)).toBe("gone");
  } finally {
    end();
  }
});

test("a number the system has no group of is gone", async () => {
  const child = Bun.spawn(["true"], { ...QUIET, detached: true });
  const end = ownChild(child);
  try {
    await child.exited;
    expect(await groupStateOf(child.pid)).toBe("gone");
    expect(await groupStateFrom(child.pid, groupReadsOfOnePass())).toBe("gone");
  } finally {
    end();
  }
});
