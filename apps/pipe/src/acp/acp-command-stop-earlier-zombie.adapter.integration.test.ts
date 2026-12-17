import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { countingCommand, probeOf, signalsHeard } from "./_acp-counting-job.ts";
import {
  atHelperPath,
  EARLIER_ARRIVAL,
  neverReapingShell,
  ownedShellGroup,
  recordIn,
} from "./_acp-earlier-arrival-scene.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import { announcedCommand, commandCall, heard, inScene } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { isExitedUnreaped } from "./_acp-unreaped-processes.ts";
import { waitUntil } from "./_acp-wait.ts";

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
/** Leaves a job in the shell's group that says each stop signal it is sent, and goes on (`_acp-counting-job.ts`); the shell exits. */
function leftJob(probe: string): string {
  return `(${countingCommand(probe)}) & exit 0`;
}

test("a command of the build before's whose shell has exited unreaped is stopped through the job it left in its group", async () => {
  await inScene(PLAIN, async (scene) => {
    await atHelperPath(scene, "exit 0");
    const shell = await neverReapingShell();
    const child = scene.launch(
      await announcedCommand(scene.witness, commandCall("call-zombie", leftJob(probeOf(scene)))),
      {
        shell,
      },
    );
    const said = heard(child);
    const shellGroup = await ownedShellGroup(said);
    await said.until("ready");
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs: AT_ONCE_MS });
    const record = await Bun.file(recordIn(scene, stops, "call-zombie")).text();
    expect(record).toMatch(EARLIER_ARRIVAL);
    const { pgid } = shellGroup;
    expect(Number(record.split(" ")[0])).toBe(pgid);
    try {
      await waitUntil(() => isExitedUnreaped(pgid), `the shell ${pgid} exited and unreaped`);
      expect((await stopNamed(stops, "call-zombie")).outcome).toBe("pending");
      // The stop signalled the job through the shell's group: the job says so before it answers the test's marker.
      expect(await signalsHeard(said, probeOf(scene))).toBe(1);
    } finally {
      stops.close();
      shellGroup.end();
    }
  });
});
