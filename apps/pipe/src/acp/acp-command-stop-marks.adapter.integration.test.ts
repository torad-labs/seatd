import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { stopNamed, stopsUnder, tokenNamed } from "./_acp-launch-stops-scene.ts";
import {
  heard,
  inScene,
  isProcessRunning,
  type Launched,
  launchCall,
  ownGroup,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";

/*
 * A command is sent its stop signal at most once, whichever connection or translator is asked: what a stop did is
 * read from the launch's own folder. Real jobs that say each signal they are sent, and the real process table.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Long enough for a signal that was sent to have been said by the job. */
const SETTLE_MS = 300;
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";

interface Stopping {
  readonly child: Launched;
  readonly said: ReturnType<typeof heard>;
  readonly token: string;
  /** Another connection, or another translator, that holds the same folder: it remembers nothing of the first. */
  stops(log?: string[]): WitnessLaunches;
}

async function counting(scene: Scene, callId: string): Promise<Stopping> {
  const child = await launchCall(scene, { callId, command: COUNTING });
  const said = heard(child);
  await said.until("ready");
  const stops = (log: string[] = []): WitnessLaunches =>
    stopsUnder({
      witnessDir: scene.witness.dir,
      facts: hostProcesses,
      observeMs: AT_ONCE_MS,
      log: (line: string): void => {
        log.push(line);
      },
    });
  const token = tokenNamed(stops(), callId);
  if (token === undefined || token === "ambiguous") {
    throw new Error(`no one launch is bound to ${callId}`);
  }
  return { child, said, token, stops };
}

/**
 * How many stop signals the job said it was sent, over its whole life: any still on its way is left time to arrive,
 * the job is then ended by the test, and everything it said is read to its end.
 */
async function signalsOf(stopping: Stopping): Promise<number> {
  await Bun.sleep(SETTLE_MS);
  ownGroup(process, stopping.child)();
  return (await stopping.said.rest()).split("\n").filter((line) => line === "term").length;
}

test("a stop leaves its mark as sent, and a stop asked of another connection of the same folder sends no second signal", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-marked");
    const first = stopping.stops();
    expect((await stopNamed(first, "call-marked")).outcome).toBe("pending");
    expect(await Bun.file(`${scene.witness.dir}/signalled/${stopping.token}`).text()).toBe("sent\n");
    first.close();
    const second = stopping.stops();
    expect((await stopNamed(second, "call-marked")).outcome).toBe("pending");
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await signalsOf(stopping)).toBe(1);
    second.close();
  });
});

test("an intent left by a translator that ended before it said the signal was sent is never followed by a signal: the command is only watched", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-intent");
    await Bun.write(`${scene.witness.dir}/signalled/${stopping.token}`, "intent\n");
    const stops = stopping.stops();
    // Whether the signal went out before that translator ended, nothing says: so none is sent, and the wait is kept.
    expect((await stopNamed(stops, "call-intent")).outcome).toBe("pending");
    expect((await stopNamed(stops, "call-intent")).outcome).toBe("pending");
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await signalsOf(stopping)).toBe(0);
    stops.close();
  });
});

test("a mark that cannot be read is not taken for none: the command is only watched", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-unread-mark");
    // A folder where the mark's file should be: it is there, and says nothing.
    await Bun.write(`${scene.witness.dir}/signalled/${stopping.token}/held`, "");
    const lines: string[] = [];
    const stops = stopping.stops(lines);
    expect((await stopNamed(stops, "call-unread-mark")).outcome).toBe("pending");
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await signalsOf(stopping)).toBe(0);
    expect(lines).toEqual([expect.stringContaining("mark could not be read")]);
    stops.close();
  });
});

test("a stop that cannot first be written down sends nothing", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopping = await counting(scene, "call-unwritten");
    // A file where the marks' folder should be: no mark can be written beside it.
    await Bun.write(`${scene.witness.dir}/signalled`, "");
    const lines: string[] = [];
    const stops = stopping.stops(lines);
    expect(await stopNamed(stops, "call-unwritten")).toEqual({ outcome: "unverified" });
    expect(isProcessRunning(stopping.child.pid)).toBe(true);
    expect(await signalsOf(stopping)).toBe(0);
    expect(lines.join("\n")).toContain("could not be recorded first");
    stops.close();
  });
});
