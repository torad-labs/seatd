import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
import { stopNamed, stopsUnder } from "./_acp-launch-stops-scene.ts";
import {
  CONVERSATION,
  heard,
  inScene,
  isProcessRunning,
  isRunning,
  type Launched,
  launchCall,
  ownGroup,
  type Scene,
  STEP,
} from "./_acp-launch-witness-scene.ts";
import { endOwned, ownFolder } from "./_acp-owned-processes.ts";
import type { WitnessLaunches } from "./acp-command-stop.adapter.ts";
import type { CommandStopResult } from "./acp-session-deps.types.ts";

/*
 * A command stop with its real parts: the hook, the shim, real jobs and the real process table. What a stop answers
 * is checked against what the system says of the processes the test itself started (`isProcessRunning`, and the exit
 * Bun saw), never against the stop's own word.
 */

afterAll(endOwned);

const PLAIN = { isScheduleDenied: false };
/** A stop given this long always sees a command end that does end, and answers as soon as it has. */
const UNTIL_SEEN_MS = 60_000;
/** A stop given this long answers a command that does not end as still running, at once. */
const AT_ONCE_MS = 20;
const SERVE = "echo ready; exec sleep 600";
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";

function stopsOf(scene: Scene, observeMs: number): WitnessLaunches {
  return stopsUnder({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs });
}

/** One call as `agy` makes it, once its job has said it is under way. */
async function serving(scene: Scene, callId: string, command: string): Promise<Launched> {
  const child = await launchCall(scene, { callId, command });
  await heard(child).until("ready");
  return child;
}

function pendingOf(result: CommandStopResult): { readonly ended: Promise<boolean> } {
  if (result.outcome !== "pending") {
    throw new Error(`the stop answered ${result.outcome}, not pending`);
  }
  return result;
}

test("a stop by the native alias stops the command agy made of the call", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-stop-2", SERVE);
    const result = await stopNamed(stopsOf(scene, UNTIL_SEEN_MS), `${CONVERSATION}/task-${STEP}`);
    expect(result.outcome).toBe("stopped");
    expect(isProcessRunning(child.pid)).toBe(false);
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });
});

test("an ambiguous alias leaves both commands running; a stop by id and its replay affect only that call", async () => {
  await inScene(PLAIN, async (scene) => {
    const older = await serving(scene, "call-twin-1", SERVE);
    const newer = await serving(scene, "call-twin-2", SERVE);
    const stops = stopsOf(scene, UNTIL_SEEN_MS);
    expect(await stopNamed(stops, `${CONVERSATION}/task-${STEP}`)).toEqual({ outcome: "ambiguous" });
    expect(isProcessRunning(older.pid)).toBe(true);
    expect(isProcessRunning(newer.pid)).toBe(true);
    expect((await stopNamed(stops, "call-twin-1")).outcome).toBe("stopped");
    expect(isProcessRunning(older.pid)).toBe(false);
    expect(isProcessRunning(newer.pid)).toBe(true);
    await older.exited;
    expect(older.signalCode).toBe("SIGTERM");
    expect(await stopNamed(stops, "call-twin-1")).toEqual({ outcome: "none" });
    expect(isProcessRunning(newer.pid)).toBe(true);
    expect(isRunning(newer)).toBe(true);
  });
});

test("a command is stopped only when every process of its group has ended, not its shell alone", async () => {
  await inScene(PLAIN, async (scene) => {
    const command = "sleep 60 & echo $!; echo ready; wait";
    const child = await launchCall(scene, { callId: "call-group", command });
    const endGroup = ownGroup(process, child);
    try {
      const member = Number((await heard(child).until("ready")).split("\n")[0]);
      expect(Number.isSafeInteger(member) && member > 1).toBe(true);
      expect(isProcessRunning(member)).toBe(true);
      const result = await stopNamed(stopsOf(scene, UNTIL_SEEN_MS), "call-group");
      expect(result.outcome).toBe("stopped");
      expect(isProcessRunning(child.pid)).toBe(false);
      expect(isProcessRunning(member)).toBe(false);
    } finally {
      endGroup();
    }
  });
});

test("a command that cleans up after the signal ends late, by itself, and the stop's watch sees it", async () => {
  const folder = `${Bun.env.TMPDIR ?? "/tmp"}/seatd-stop-late-${crypto.randomUUID()}`;
  const endFolder = ownFolder(folder);
  try {
    await inScene(PLAIN, async (scene) => {
      const go = `${folder}/go`;
      const command = `trap 'while [ ! -e ${go} ]; do sleep 0.02; done; exit 0' TERM; echo ready; while :; do sleep 0.05; done`;
      const child = await serving(scene, "call-late", command);
      const endGroup = ownGroup(process, child);
      try {
        const result = await stopNamed(stopsOf(scene, AT_ONCE_MS), "call-late");
        const pending = pendingOf(result);
        expect(isProcessRunning(child.pid)).toBe(true);
        await Bun.write(go, "");
        expect(await pending.ended).toBe(true);
        await child.exited;
        // Its own exit, with its own code: nothing forced it.
        expect(child.exitCode).toBe(0);
        expect(child.signalCode).toBeNull();
      } finally {
        endGroup();
      }
    });
  } finally {
    endFolder();
  }
});

test("a second and a third stop of a command still running signal it no more, and wait on the same exit", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call-twice", command: COUNTING });
    const endGroup = ownGroup(process, child);
    try {
      const said = heard(child);
      await said.until("ready");
      const stops = stopsOf(scene, AT_ONCE_MS);
      const target = "call-twice";
      const [first, second] = await Promise.all([stopNamed(stops, target), stopNamed(stops, target)]);
      await said.until("term");
      const third = await stopNamed(stops, target);
      expect([first.outcome, second.outcome, third.outcome]).toEqual(["pending", "pending", "pending"]);
      expect(pendingOf(second).ended).toBe(pendingOf(first).ended);
      expect(pendingOf(third).ended).toBe(pendingOf(first).ended);
      expect(isProcessRunning(child.pid)).toBe(true);
      endGroup();
      expect(await pendingOf(first).ended).toBe(true);
      expect((await said.rest()).split("\n").filter((line) => line === "term")).toHaveLength(1);
    } finally {
      endGroup();
    }
  });
});

test("a command that ended by itself is found not running, and nothing is signalled", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call-done", command: "echo ready" });
    await child.exited;
    const result = await stopNamed(stopsOf(scene, UNTIL_SEEN_MS), "call-done");
    expect(result).toEqual({ outcome: "none" });
    expect(child.exitCode).toBe(0);
    expect(child.signalCode).toBeNull();
  });
});
