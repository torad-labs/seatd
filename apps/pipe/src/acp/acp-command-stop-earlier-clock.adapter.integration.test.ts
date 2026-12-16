import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { atHelperPath, begun, EARLIER_ARRIVAL, recordIn } from "./_acp-earlier-arrival-scene.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import { heard, inScene, isProcessRunning } from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";

/*
 * The build before this one's proof of a launch is parentage and age (`acp-command-stop-earlier.adapter.ts`): that
 * the recorded shell runs under this translator and did not begin after the second its shim recorded. It asks
 * nothing of how that second stands to the clock now. A clock set back after the launch leaves the second ahead of
 * it, and the command is stopped all the same, as that build stopped it.
 *
 * A real shim's own arrival, left as it was written, a real shell and the real process table. The clock set back is
 * the one this process reads, which every case of a file reads: so this case has a file to itself.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** How far the clock is set back: well past what that build's proof lets `ps` and the shim's second differ by. */
const CLOCK_BACK_MS = 10_000;

/** Sets the clock this process reads back by `backMs`, as a host's clock is set back; its answer puts it right. */
function clockSetBack(backMs: number): () => void {
  const { now } = Date;
  Date.now = (): number => now() - backMs;
  return (): void => {
    Date.now = now;
  };
}

test("a command whose arrival the build before's shim wrote is stopped as that build stopped it after the clock is set back ten seconds: the second it arrived in is one the clock has not reached again, and it is still signalled and seen to end", async () => {
  await inScene(PLAIN, async (scene) => {
    await atHelperPath(scene, "exit 0");
    const child = await begun(scene, { callId: "call-clock", command: "echo ready; exec sleep 30" });
    await heard(child).until("ready");
    const stops = stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses });
    expect(await Bun.file(recordIn(scene, stops, "call-clock")).text()).toMatch(EARLIER_ARRIVAL);
    const putRight = clockSetBack(CLOCK_BACK_MS);
    try {
      expect(await stopNamed(stops, "call-clock")).toMatchObject({ outcome: "stopped" });
    } finally {
      putRight();
    }
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
    expect(isProcessRunning(child.pid)).toBe(false);
    stops.close();
  });
});
