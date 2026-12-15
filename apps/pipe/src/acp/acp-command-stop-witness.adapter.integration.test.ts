import { afterAll, expect, test } from "bun:test";
import { hostProcesses } from "../composition/platform.ts";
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
import { type WitnessLaunches, witnessLaunchesOf } from "./acp-command-stop.adapter.ts";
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
/** Ignores the stop's signal, in the shell and in what it becomes. */
const DEAF = "trap '' TERM; echo ready; exec sleep 600";
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
const RACES = 8;

function stopsOf(scene: Scene, observeMs: number): WitnessLaunches {
  return witnessLaunchesOf({ witnessDir: scene.witness.dir, facts: hostProcesses, observeMs });
}

/** One call as `agy` makes it, once its job has said it is under way. */
async function serving(scene: Scene, callId: string, command: string): Promise<Launched> {
  const child = await launchCall(scene, { callId, command });
  await heard(child).until("ready");
  return child;
}

function pendingOf(result: CommandStopResult): Extract<CommandStopResult, { readonly outcome: "pending" }> {
  if (result.outcome !== "pending") {
    throw new Error(`the stop answered ${result.outcome}, not pending`);
  }
  return result;
}

test("a stop by call id answers stopped only once the witnessed command has ended", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-stop-1", SERVE);
    const result = await stopsOf(scene, UNTIL_SEEN_MS).stopCommand({ taskId: "call-stop-1", command: SERVE });
    expect(result).toMatchObject({ outcome: "stopped" });
    // The answer is not ahead of the exit: nothing of the command runs by the time it is given.
    expect(isProcessRunning(child.pid)).toBe(false);
    expect(result).toHaveProperty("knownAs", expect.arrayContaining(["call-stop-1"]));
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });
});

test("a stop by the native alias stops the command agy made of the call", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-stop-2", SERVE);
    const result = await stopsOf(scene, UNTIL_SEEN_MS).stopCommand({
      taskId: `${CONVERSATION}/task-${STEP}`,
      command: SERVE,
    });
    expect(result.outcome).toBe("stopped");
    expect(isProcessRunning(child.pid)).toBe(false);
    await child.exited;
    expect(child.signalCode).toBe("SIGTERM");
  });
});

test("of two commands alike in every word, only the one named ends, whichever started first", async () => {
  await inScene(PLAIN, async (scene) => {
    const older = await serving(scene, "call-twin-1", SERVE);
    const newer = await serving(scene, "call-twin-2", SERVE);
    const stops = stopsOf(scene, UNTIL_SEEN_MS);
    expect((await stops.stopCommand({ taskId: "call-twin-1", command: SERVE })).outcome).toBe("stopped");
    expect(isProcessRunning(older.pid)).toBe(false);
    expect(isProcessRunning(newer.pid)).toBe(true);
    await older.exited;
    expect(older.signalCode).toBe("SIGTERM");
    expect(isRunning(newer)).toBe(true);
  });
});

test("two live calls claiming one native alias are refused, both keep running", async () => {
  await inScene(PLAIN, async (scene) => {
    const first = await serving(scene, "call-stop-3", SERVE);
    const second = await serving(scene, "call-stop-4", SERVE);
    const result = await stopsOf(scene, UNTIL_SEEN_MS).stopCommand({
      taskId: `${CONVERSATION}/task-${STEP}`,
      command: SERVE,
    });
    expect(result).toEqual({ outcome: "ambiguous" });
    expect(isProcessRunning(first.pid)).toBe(true);
    expect(isProcessRunning(second.pid)).toBe(true);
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
      const result = await stopsOf(scene, UNTIL_SEEN_MS).stopCommand({ taskId: "call-group", command });
      expect(result.outcome).toBe("stopped");
      expect(isProcessRunning(child.pid)).toBe(false);
      expect(isProcessRunning(member)).toBe(false);
    } finally {
      endGroup();
    }
  });
});

test("a command that ignores the signal is answered as pending and keeps running until it ends", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await serving(scene, "call-deaf", DEAF);
    const result = await stopsOf(scene, AT_ONCE_MS).stopCommand({ taskId: "call-deaf", command: DEAF });
    const pending = pendingOf(result);
    expect(isProcessRunning(child.pid)).toBe(true);
    expect(isRunning(child)).toBe(true);
    // The test's own end of it, long after the stop answered: the watch says the exit when it happens.
    child.kill("SIGKILL");
    expect(await pending.ended).toBe(true);
    expect(isProcessRunning(child.pid)).toBe(false);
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
        const result = await stopsOf(scene, AT_ONCE_MS).stopCommand({ taskId: "call-late", command });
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
      const target = { taskId: "call-twice", command: COUNTING };
      const [first, second] = await Promise.all([stops.stopCommand(target), stops.stopCommand(target)]);
      await said.until("term");
      const third = await stops.stopCommand(target);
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

test("a stop of a command already stopped finds it not running and touches no other", async () => {
  await inScene(PLAIN, async (scene) => {
    const stopped = await serving(scene, "call-again-1", SERVE);
    const other = await serving(scene, "call-again-2", SERVE);
    const stops = stopsOf(scene, UNTIL_SEEN_MS);
    const target = { taskId: "call-again-1", command: SERVE };
    expect((await stops.stopCommand(target)).outcome).toBe("stopped");
    await stopped.exited;
    expect(await stops.stopCommand(target)).toEqual({ outcome: "none" });
    expect(isProcessRunning(other.pid)).toBe(true);
  });
});

test("a command that ended by itself is found not running, and nothing is signalled", async () => {
  await inScene(PLAIN, async (scene) => {
    const child = await launchCall(scene, { callId: "call-done", command: "echo ready" });
    await child.exited;
    const result = await stopsOf(scene, UNTIL_SEEN_MS).stopCommand({
      taskId: "call-done",
      command: "echo ready",
    });
    expect(result).toEqual({ outcome: "none" });
    expect(child.exitCode).toBe(0);
    expect(child.signalCode).toBeNull();
  });
});

test("a stop racing a command's own exit says stopped or not running, and its neighbour runs on", async () => {
  await inScene(PLAIN, async (scene) => {
    const neighbour = await serving(scene, "call-race-neighbour", SERVE);
    const stops = stopsOf(scene, UNTIL_SEEN_MS);
    for (let race = 0; race < RACES; race += 1) {
      const callId = `call-race-${race}`;
      const child = await launchCall(scene, { callId, command: "echo ready" });
      // Not awaited to its end: the stop arrives while the command is ending.
      const result = await stops.stopCommand({ taskId: callId, command: "echo ready" });
      expect(["stopped", "none"]).toContain(result.outcome);
      await child.exited;
      expect(isProcessRunning(child.pid)).toBe(false);
    }
    expect(isProcessRunning(neighbour.pid)).toBe(true);
    expect(isRunning(neighbour)).toBe(true);
  });
});
