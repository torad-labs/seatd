import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { run } from "./_acp-carried-scene.ts";
import { atHelperPath, EARLIER_ARRIVAL, recordIn } from "./_acp-earlier-arrival-scene.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import { announcedCommand, commandCall, heard, inScene } from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import { isExitedUnreaped } from "./_acp-unreaped-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import { errorCode } from "./acp-error.policy.ts";

/*
 * A command of the build before's whose shell has exited and is not yet reaped, its children still running in the
 * group the shell led: a stop reaches them through the group, as that build's stop did. The shell's parent here is a
 * program of the test's own that never reaps it, so the shell is the kernel's own zombie, and the job says each stop
 * signal it is sent.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Long enough for a signal that was sent to have been said by the job. */
const SETTLE_MS = 1000;
/** Leaves a job in the shell's group that says each stop signal it is sent, and goes on; the shell exits. */
const LEFT_JOB = "(trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done) & exit 0";

/**
 * Stands where `bash` is run: starts bash leading a group of its own, with the words it was given, and never reaps it,
 * as a parent that has stopped looking after its children does.
 */
const NEVER_REAPS = `#!/usr/bin/env perl
my $shell = fork();
die unless defined $shell;
if ($shell == 0) { setpgrp(0, 0); exec "bash", @ARGV; die }
sleep 600;
`;

async function neverReapingShell(): Promise<string> {
  const folder = `/tmp/seatd-earlier-zombie-${crypto.randomUUID()}`;
  ownFolder(folder);
  await Bun.write(`${folder}/shell`, NEVER_REAPS);
  run("chmod", "700", `${folder}/shell`);
  return `${folder}/shell`;
}

/** Ends the job's group while the unreaped shell still holds its number, so the number can name no other group. */
function endGroup(pgid: number): void {
  try {
    process.kill(-pgid, "SIGKILL");
  } catch (error: unknown) {
    if (errorCode(error) !== "ESRCH") {
      throw error;
    }
  }
}

test("a command of the build before's whose shell has exited unreaped is stopped through the job it left in its group", async () => {
  await inScene(PLAIN, async (scene) => {
    await atHelperPath(scene, "exit 0");
    const shell = await neverReapingShell();
    const child = scene.launch(await announcedCommand(scene.witness, commandCall("call-zombie", LEFT_JOB)), {
      shell,
    });
    const said = heard(child);
    await said.until("ready");
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs: AT_ONCE_MS });
    const record = await Bun.file(recordIn(scene, stops, "call-zombie")).text();
    expect(record).toMatch(EARLIER_ARRIVAL);
    const pgid = Number(record.split(" ")[0]);
    try {
      await waitUntil(() => isExitedUnreaped(pgid), `the shell ${pgid} exited and unreaped`);
      expect((await stopNamed(stops, "call-zombie")).outcome).toBe("pending");
      const isSaid = said.until("term").then(() => true);
      expect(await Promise.race([isSaid, Bun.sleep(SETTLE_MS).then(() => false)])).toBe(true);
    } finally {
      stops.close();
      endGroup(pgid);
    }
  });
});
