import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import {
  announcedCommand,
  CONVERSATION,
  commandCall,
  heard,
  inScene,
  isProcessRunning,
  launchCall,
  recorded,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, ownChild, ownFolder, waitFor } from "./_acp-owned-processes.ts";
import { isExitedUnreaped, isOver, pidSaidBy, stateOf } from "./_acp-unreaped-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";

/*
 * What a stop answers for a command it signals nothing of, with its real parts: the hook, the shim, real jobs and the
 * host's own reads. A command is called no longer running only once the system has no group of its number. One whose
 * shell has exited and is not yet reaped is not called so, however often it is asked, and is once the system has
 * reaped it; one that left a process running is answered for while that process runs. What state a process is in is
 * read from `ps`, and never from what is under test.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long answers what it sees at once. */
const AT_ONCE_MS = 20;
/** A stop given this long sees whatever the test makes happen while it waits. */
const UNTIL_SEEN_MS = 60_000;
const PATH_VARIABLE = "PATH";
const CONVERSATION_VARIABLE = "ANTIGRAVITY_CONVERSATION_ID";

/**
 * A program that starts the command it is given as `agy` starts one, `bash -c` found on PATH and leading a process
 * group of its own, says that shell's pid, and then stays without ever reaping it: once the command has ended, its
 * shell is left exited and unreaped for as long as this runs.
 */
const KEEPS_ITS_SHELL_UNREAPED = [
  "my $pid = fork();",
  "die unless defined $pid;",
  "if ($pid == 0) { setpgrp(0, 0); open(STDOUT, '>', '/dev/null') or die; exec('bash', '-c', $ARGV[0]) or die }",
  "$| = 1;",
  'print "$pid\\n";',
  "sleep 600 while 1;",
].join(" ");

function stopsOf(scene: Scene, observeMs: number, lines: string[] = []): WitnessLaunches {
  return stopsUnder({
    witnessDir: scene.witness.dir,
    facts: hostProcesses,
    observeMs,
    log: (line: string): void => {
      lines.push(line);
    },
  });
}

test("a command whose shell has exited and is not yet reaped is not called over, however often it is asked, and is once the system has reaped it", async () => {
  await inScene(PLAIN, async (scene) => {
    const { witness } = scene;
    const callId = "call-unreaped";
    const command = await announcedCommand(witness, commandCall(callId, "echo ready"));
    const keeper = Bun.spawn(["perl", "-e", KEEPS_ITS_SHELL_UNREAPED, command], {
      env: {
        ...Bun.env,
        [PATH_VARIABLE]: `${witness.binDir}:${Bun.env.PATH ?? ""}`,
        [CONVERSATION_VARIABLE]: CONVERSATION,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
    });
    const end = ownChild(keeper);
    try {
      const shell = await pidSaidBy(keeper);
      await recorded(witness, callId);
      await waitFor(
        () => isExitedUnreaped(shell),
        "the command's shell exited and unreaped",
        () => isOver(keeper),
      );
      const lines: string[] = [];
      const brief = stopsOf(scene, AT_ONCE_MS, lines);
      // Nothing of the command runs, and the same is seen each time: the system still has its group.
      expect(await stopNamed(brief, callId)).toEqual({ outcome: "unverified" });
      expect(await stopNamed(brief, callId)).toEqual({ outcome: "unverified" });
      expect(isExitedUnreaped(shell)).toBe(true);
      expect(lines).toHaveLength(2);
      expect(lines[0]).toContain(callId);
      // A stop that waits sees the system reap it, which it does once the shell's parent is gone.
      const waiting = stopNamed(stopsOf(scene, UNTIL_SEEN_MS), callId);
      keeper.kill("SIGKILL");
      expect(await waiting).toEqual({ outcome: "none" });
      expect(stateOf(shell)).toBe("");
    } finally {
      end();
    }
  });
});

test("a job whose shell exited leaving a process running is answered for while that process runs, however long the stop would wait", async () => {
  const folder = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-stop-left-${crypto.randomUUID()}`;
  const endFolder = ownFolder(folder);
  try {
    await inScene(PLAIN, async (scene) => {
      // What the shell leaves behind runs only as long as the test's own file exists: the test ends it by that alone.
      const keep = `${folder}/keep`;
      await Bun.write(keep, "");
      const command = `(trap 'echo signalled' TERM; while [ -e ${keep} ]; do sleep 0.05; done) & echo $!; echo ready`;
      const child = await launchCall(scene, { callId: "call-left", command });
      const said = heard(child);
      const left = Number((await said.until("ready")).split("\n")[0]);
      expect(Number.isSafeInteger(left) && left > 1).toBe(true);
      await child.exited;
      const stops = stopsOf(scene, UNTIL_SEEN_MS);
      // The file is removed only after the stop has answered: a stop that waited for the group's end would not answer.
      expect(await stopNamed(stops, "call-left")).toEqual({ outcome: "unverified" });
      expect(isProcessRunning(left)).toBe(true);
      endFolder();
      expect(await said.rest()).not.toContain("signalled");
      expect(await stopNamed(stops, "call-left")).toEqual({ outcome: "none" });
    });
  } finally {
    endFolder();
  }
});
