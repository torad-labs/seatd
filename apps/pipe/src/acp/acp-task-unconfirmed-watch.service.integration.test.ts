import { afterAll, expect, test } from "bun:test";
import { taskRowId } from "./_acp-fake.ts";
import { updateOf } from "./_acp-fake-connection.ts";
import {
  commandRun,
  endedInForeground,
  inSessionScene,
  type SessionScene,
  served,
  taskOf,
} from "./_acp-launch-session-scene.ts";
import {
  announcedCommand,
  commandCall,
  heard,
  type Launched,
  ownGroup,
  recorded,
  STEP,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { untilGroupGone } from "./_acp-unreaped-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import { arrayField, isJsonRecord } from "./acp-json.policy.ts";

/*
 * Which commands the watch begun at an interrupt ends the row of, and which it leaves alone, over real jobs: the
 * session, the drawer, the connection's real witness and watch, the real hook and shims, and shells the test starts
 * and ends by its own hand. Each case is held to what Desktop was told (the row's frames and the list of running
 * rows) and to which jobs ran: a row is retired by the exit of its own command alone, and never after `agy` reported
 * its end, after its connection's watches closed, for a command `agy` had left running, or for another command that
 * bears the id Desktop knows the row by.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** Longer than the watch leaves between two looks this soon after it began, so an exit it watched was seen. */
const SEEN_MS = 1500;
/** Longer than one look of the watch takes. */
const LOOK_MS = 300;
const GONE = "No longer running; its outcome was not reported.";
const SEEN_BY_WATCH = "outcome=interrupted_exit_seen_by_watch";

/** `agy` begins a command in the open turn: its hook is asked, the call is told, its shell runs. It is not answered. */
async function runningInForeground(
  world: SessionScene,
  call: { readonly id: string; readonly step: number },
): Promise<Launched> {
  const line = await announcedCommand(world.scene.witness, {
    ...commandCall(call.id, COUNTING),
    stepIdx: call.step,
  });
  world.agy.emit(commandRun(call.id, COUNTING));
  await waitUntil(
    () => world.emitted.some((frame) => frame.subtype === "task_started" && frame.tool_use_id === call.id),
    "the call's row",
  );
  const shell = world.scene.launch(line);
  await recorded(world.scene.witness, call.id);
  await heard(shell).until("ready");
  return shell;
}

/** The rows of Desktop's latest background list. */
function listed(world: SessionScene): readonly unknown[] {
  const latest = world.emitted.findLast((frame) => frame.subtype === "background_tasks_changed");
  return arrayField(latest, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

/** How often a row was told that it no longer runs, its outcome unreported. */
function toldGone(world: SessionScene, row: string): number {
  return world.emitted.filter(
    (frame) => frame.subtype === "task_progress" && frame.task_id === row && frame.summary === GONE,
  ).length;
}

test("agy's own report of an interrupted command is its one end, and its processes seen gone afterwards add none", async () => {
  await inSessionScene(async (world) => {
    const shell = await runningInForeground(world, { id: "call-a", step: STEP });
    const endGroup = ownGroup(process, shell);
    try {
      const row = taskRowId(world.emitted, "call-a");
      await world.interrupt();
      world.agy.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId: "call-a", status: "failed" }));
      await waitUntil(() => world.endsOf("call-a").length === 1, "the reported end");
      expect(world.endsOf("call-a")).toEqual(["failed"]);

      endGroup();
      await shell.exited;
      // Its processes are gone, every one of them and not the shell alone, before what the watch saw is looked at.
      await untilGroupGone(process, shell.pid);
      await Bun.sleep(SEEN_MS);
      expect(world.endsOf("call-a")).toEqual(["failed"]);
      expect(toldGone(world, row)).toBe(0);
      expect(world.logs.some((line) => line.includes(SEEN_BY_WATCH))).toBe(false);
    } finally {
      endGroup();
    }
  });
});

test("a watch that ended with its connection saw nothing: the row is told no end and stays listed though its command then exits", async () => {
  await inSessionScene(async (world) => {
    const shell = await runningInForeground(world, { id: "call-a", step: STEP });
    const endGroup = ownGroup(process, shell);
    try {
      const row = taskRowId(world.emitted, "call-a");
      await world.interrupt();
      world.closeStops();
      // A look already under way when the watches closed is let finish: it saw the command running.
      await Bun.sleep(LOOK_MS);
      endGroup();
      await shell.exited;
      // The command has exited, its group gone and not its shell alone, before what its exit drew is looked at.
      await untilGroupGone(process, shell.pid);
      await Bun.sleep(SEEN_MS);
      expect(world.endsOf("call-a")).toEqual([]);
      expect(toldGone(world, row)).toBe(0);
      expect(listed(world)).toEqual([row]);
    } finally {
      endGroup();
    }
  });
});

test("the interrupt's watch retires the interrupted command's row alone: a task agy had left running, ended at the same moment, stays listed and is told nothing", async () => {
  await inSessionScene(async (world) => {
    const released = await served(world, { callId: "call-r", step: STEP, command: COUNTING });
    const endReleased = ownGroup(process, released);
    const shell = await runningInForeground(world, { id: "call-f", step: STEP + 1 });
    const endGroup = ownGroup(process, shell);
    try {
      const releasedRow = taskRowId(world.emitted, taskOf(STEP));
      const foregroundRow = taskRowId(world.emitted, "call-f");
      await world.interrupt();
      expect(listed(world)).toEqual([releasedRow, foregroundRow]);

      endReleased();
      endGroup();
      await Promise.all([released.exited, shell.exited]);
      await waitUntil(() => !listed(world).includes(foregroundRow), "the interrupted row's retirement");
      await Bun.sleep(SEEN_MS);
      expect(toldGone(world, foregroundRow)).toBe(1);
      // The released task is `agy`'s to report: nothing watched it, and it is told nothing.
      expect(listed(world)).toEqual([releasedRow]);
      expect(toldGone(world, releasedRow)).toBe(0);
      expect(world.ends(STEP)).toEqual([]);
    } finally {
      endReleased();
      endGroup();
    }
  });
});

test("an interrupted call shown under an id another command was launched under is not retired by that command's exit", async () => {
  await inSessionScene(async (world) => {
    await endedInForeground(world, "call-x");
    // The id is used again, for a command no hook has announced: its row is shown under a made-up face.
    world.agy.emit(commandRun("call-x", COUNTING));
    await waitUntil(
      () => world.emitted.some((line) => line.subtype === "task_started" && line.tool_use_id === "call-x_r2"),
      "the second use's row",
    );
    const row = taskRowId(world.emitted, "call-x_r2");
    // Another command bears that face as the id `agy` gave its call, and runs: its launch is recorded under it.
    const commandLine = await announcedCommand(world.scene.witness, commandCall("call-x_r2", COUNTING));
    const other = world.scene.launch(commandLine);
    const endOther = ownGroup(process, other);
    try {
      await recorded(world.scene.witness, "call-x_r2");
      await heard(other).until("ready");
      await world.interrupt();
      expect(listed(world)).toEqual([row]);

      endOther();
      await other.exited;
      await Bun.sleep(SEEN_MS);
      expect(listed(world)).toEqual([row]);
      expect(toldGone(world, row)).toBe(0);
      expect(world.endsOf("call-x_r2")).toEqual([]);
      expect(world.logs.some((entry) => entry.includes(SEEN_BY_WATCH))).toBe(false);
    } finally {
      endOther();
    }
  });
});
