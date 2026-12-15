import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import {
  heard,
  inScene,
  isProcessRunning,
  type Launched,
  launchCall,
  ownGroup,
  type Scene,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import { type WitnessLaunches, witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
import type { CommandStopResult } from "./acp-session-deps.types.ts";

/*
 * The watch of a witnessed launch that signals nothing (`watchCommand`), with its real parts: the hook, the shim, real
 * jobs and the real process table. It is for a command whose turn was interrupted, which no Stop named. What the watch
 * says is checked against what the system says of the processes the test itself started, and against what the job
 * says it was sent.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
/** Long enough for several looks of a watch at a group that still runs. */
const SEVERAL_LOOKS_MS = 150;
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";

function launchesOf(scene: Scene): WitnessLaunches {
  return witnessLaunchesOf({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs: AT_ONCE_MS });
}

/** One call as `agy` makes it, once its job has said it is under way; what it says is read as it comes. */
async function serving(
  scene: Scene,
  callId: string,
): Promise<{ readonly child: Launched; readonly said: ReturnType<typeof heard> }> {
  const child = await launchCall(scene, { callId, command: COUNTING });
  const said = heard(child);
  await said.until("ready");
  return { child, said };
}

/** What the watch has settled with after `ms`, or `"watching"` while it has not. */
async function after(watched: Promise<boolean> | undefined, ms: number): Promise<boolean | "watching"> {
  if (watched === undefined) {
    throw new Error("the launch was not watched");
  }
  return await Promise.race([watched, Bun.sleep(ms).then((): "watching" => "watching")]);
}

/** The watch a stop that did not see its command end is left waiting on. */
function watchOf(result: CommandStopResult): Promise<boolean> {
  if (result.outcome !== "pending") {
    throw new Error(`the stop answered ${result.outcome}, not pending`);
  }
  return result.ended;
}

function signalsIn(said: string): readonly string[] {
  return said.split("\n").filter((line) => line === "term");
}

test("a watch signals nothing, and says the command gone only once every process of it has ended", async () => {
  await inScene(PLAIN, async (scene) => {
    const { child, said } = await serving(scene, "call-watch");
    const endGroup = ownGroup(process, child);
    try {
      const watched = launchesOf(scene).watchCommand?.({ taskId: "call-watch", command: undefined });
      expect(await after(watched, SEVERAL_LOOKS_MS)).toBe("watching");
      expect(isProcessRunning(child.pid)).toBe(true);
      // The test's own end of it: the watch says the exit when it happens.
      endGroup();
      expect(await watched).toBe(true);
      expect(isProcessRunning(child.pid)).toBe(false);
      expect(signalsIn(await said.rest())).toEqual([]);
    } finally {
      endGroup();
    }
  });
});

test("a stop of a command already watched still signals it, once, and both wait on the one watch", async () => {
  await inScene(PLAIN, async (scene) => {
    const { child, said } = await serving(scene, "call-both");
    const endGroup = ownGroup(process, child);
    try {
      const launches = launchesOf(scene);
      const target = { taskId: "call-both", command: undefined };
      const watched = launches.watchCommand?.(target);
      const first = await launches.stopCommand(target);
      await said.until("term");
      const second = await launches.stopCommand(target);
      // The stop's watch is the one begun before it, and a watch asked for after the stop is the same again.
      expect(watchOf(first)).toBe(watchOf(second));
      expect(watched).toBe(watchOf(first));
      expect(launches.watchCommand?.(target)).toBe(watchOf(first));
      expect(isProcessRunning(child.pid)).toBe(true);
      endGroup();
      expect(await watched).toBe(true);
      expect(signalsIn(await said.rest())).toHaveLength(1);
    } finally {
      endGroup();
    }
  });
});

test("a command that had ended by itself is seen gone at once, and a launch no hook announced is not watched", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call-done", command: "echo ready" });
    await child.exited;
    const launches = launchesOf(scene);
    expect(await launches.watchCommand?.({ taskId: "call-done", command: undefined })).toBe(true);
    expect(launches.watchCommand?.({ taskId: "call-never", command: undefined })).toBeUndefined();
  });
});

test("a watch whose connection closes ends with nothing seen, and its command runs on", async () => {
  await inScene(PLAIN, async (scene) => {
    const { child } = await serving(scene, "call-closing");
    const endGroup = ownGroup(process, child);
    try {
      const launches = launchesOf(scene);
      const watched = launches.watchCommand?.({ taskId: "call-closing", command: undefined });
      launches.close();
      expect(await watched).toBe(false);
      expect(isProcessRunning(child.pid)).toBe(true);
    } finally {
      endGroup();
    }
  });
});

test("what a shell left running after it exited is watched until it has ended too, and is sent no signal", async () => {
  const folder = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-watch-orphan-${crypto.randomUUID()}`;
  const endFolder = ownFolder(folder);
  try {
    await inScene(PLAIN, async (scene) => {
      // What the shell leaves behind runs only as long as the test's own file exists: the test ends it by that alone.
      const keep = `${folder}/keep`;
      await Bun.write(keep, "");
      const command = `(trap 'echo term' TERM; while [ -e ${keep} ]; do sleep 0.05; done) & echo $!; echo ready`;
      const child = await launchCall(scene, { callId: "call-orphan", command });
      const said = heard(child);
      const left = Number((await said.until("ready")).split("\n")[0]);
      expect(Number.isSafeInteger(left) && left > 1).toBe(true);
      await child.exited;
      const watched = launchesOf(scene).watchCommand?.({ taskId: "call-orphan", command: undefined });
      expect(await after(watched, SEVERAL_LOOKS_MS)).toBe("watching");
      expect(isProcessRunning(left)).toBe(true);
      endFolder();
      expect(await watched).toBe(true);
      expect(isProcessRunning(left)).toBe(false);
      expect(signalsIn(await said.rest())).toEqual([]);
    });
  } finally {
    endFolder();
  }
});
