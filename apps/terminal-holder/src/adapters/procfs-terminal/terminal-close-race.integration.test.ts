import { expect, test } from "bun:test";
import { testsOn } from "@seatd/host/_platform-tests";
import { createLinuxProcessFacts } from "@seatd/host/linux/process-facts.adapter";
import {
  BASH,
  closeOf,
  isProvenWithin,
  launchIn,
  launchOn,
  startOf,
  WAIT_MS,
} from "./_procfs-terminal-world.ts";
import { createProcfsTerminalEvidence } from "./terminal-evidence.adapter.ts";

/*
 * The race milestone 06 found in Linux's bracket (its status), in a file of its own, since tests in one file run
 * concurrently and another test's terminals would change which descriptors and index a launch is given. A shell at
 * its prompt holds three master descriptors on one pty. Closed inside another launch's bracket, the kernel frees its
 * index within a few ms, and the launch takes the same three numbers and the same index: its bracket sees nothing
 * new, and it is never proven. A close goes through the evidence's turn, so it waits for the bracket.
 */

/** Longer than the kernel takes to free a closed pty's index: under 5 ms on a Linux build machine. */
const INDEX_RELEASE_MS = 20;
const TEST_MS = 20_000;

testsOn("linux", () => {
  test(
    "a terminal closed while another launch is bracketed never takes that launch's proof away",
    async () => {
      const evidence = createProcfsTerminalEvidence({ facts: createLinuxProcessFacts() });
      // A shell at its prompt holds three master descriptors on one pty. Once they close and the kernel frees its
      // index (a few ms), a launch takes the same three numbers and the same index: nothing new for its bracket.
      const other = await launchOn(evidence, BASH);
      const bracket = await evidence.begin();
      const closing = closeOf(other.watch, other.terminal);
      await Bun.sleep(INDEX_RELEASE_MS);
      const shell = await launchIn(bracket, BASH);
      try {
        await closing;
        const start = startOf(shell.subprocess.pid);
        expect(await isProvenWithin(shell.watch, { start, ms: WAIT_MS })).toBe(true);
      } finally {
        await Promise.all([shell.end(), other.end()]);
      }
    },
    TEST_MS,
  );
});
