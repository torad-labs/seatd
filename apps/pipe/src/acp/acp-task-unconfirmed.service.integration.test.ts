import { afterAll, expect, test } from "bun:test";
import { findControlReply, taskRowId } from "./_acp-fake.ts";
import { commandRun, inSessionScene, type SessionScene, taskOf } from "./_acp-launch-session-scene.ts";
import {
  announcedCommand,
  commandCall,
  heard,
  isProcessRunning,
  type Launched,
  ownGroup,
  recorded,
  STEP,
} from "./_acp-launch-witness-scene.ts";
import { endOwned } from "./_acp-owned-processes.ts";
import { untilGroupGone } from "./_acp-unreaped-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField } from "./acp-json.policy.ts";

/*
 * A command whose turn the person interrupted, with nothing given in place of any part: the session, the drawer, the
 * connection's real witness, stop and watch, the real hook and shims, and real shells. The interrupt signals nothing
 * and tells the row no end; the row ends once the command's own processes are seen gone, or with a Stop of it. An
 * exit nobody reported is told as no terminal status: the row is told that it no longer runs and leaves the list, and
 * it is called stopped only when a Stop signalled the command and its exit was then seen. What is said of the command
 * is checked against what the system says of the shell the test started.
 */

// A scene whose test Bun timed out never reached its `finally`: the file's own scope ends what it left.
afterAll(endOwned);

const CALL = "call-a";
/** Says each stop signal it is sent, and goes on. */
const COUNTING = "trap 'echo term' TERM; echo ready; while :; do sleep 0.05; done";
/** Says the stop signal it is sent, and ends. */
const YIELDING = "trap 'echo term; exit 0' TERM; echo ready; while :; do sleep 0.05; done";
/** Longer than the wait of no length the session is given, so what a watch saw has been drawn. */
const DRAWN_MS = 30;
/** Long enough that a Stop asked right after the command ended is answered before the watch's own wait is over. */
const AGY_FIRST_MS = 5000;
const SEEN_BY_WATCH = "outcome=interrupted_exit_seen_by_watch";
const SEEN_BY_STOP = "outcome=interrupted_exit_seen_by_stop";
const GONE = "No longer running; its outcome was not reported.";

/** How often the call's row was told that it no longer runs, its outcome unreported. */
function toldGone(world: SessionScene): number {
  return world.emitted.filter(
    (frame) => frame.subtype === "task_progress" && frame.tool_use_id === CALL && frame.summary === GONE,
  ).length;
}

/** `agy` begins a command in the open turn: its hook is asked, the call is told, its shell runs. It is not answered. */
async function runningInForeground(world: SessionScene, command: string): Promise<Launched> {
  const line = await announcedCommand(world.scene.witness, {
    ...commandCall(CALL, command),
    stepIdx: STEP,
  });
  world.agy.emit(commandRun(CALL, command));
  await waitUntil(
    () => world.emitted.some((frame) => frame.subtype === "task_started" && frame.tool_use_id === CALL),
    "the call's row",
  );
  const shell = world.scene.launch(line);
  await recorded(world.scene.witness, CALL);
  return shell;
}

/** The rows of Desktop's latest background list. */
function listed(world: SessionScene): readonly unknown[] {
  const latest = world.emitted.findLast((frame) => frame.subtype === "background_tasks_changed");
  return arrayField(latest, "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
}

/** The body of the reply to `requestId`. */
function replied(world: SessionScene, requestId: string): JsonRecord | undefined {
  return recordField(findControlReply(world.emitted, requestId), "response");
}

/** The lines the job said it was signalled with. */
function signalsIn(said: string): readonly string[] {
  return said.split("\n").filter((line) => line === "term");
}

test("an interrupted command is sent no signal and told no end while it runs, and its row is retired once, with no terminal status, when it is seen gone", async () => {
  await inSessionScene(async (world) => {
    const shell = await runningInForeground(world, COUNTING);
    const endGroup = ownGroup(process, shell);
    try {
      const said = heard(shell);
      await said.until("ready");
      const row = taskRowId(world.emitted, CALL);
      await world.interrupt();
      await Bun.sleep(DRAWN_MS);
      expect(isProcessRunning(shell.pid)).toBe(true);
      expect(world.endsOf(CALL)).toEqual([]);
      expect(listed(world)).toEqual([row]);

      // The command ends, by the test's own hand: nothing of the session ended it.
      endGroup();
      await waitUntil(() => listed(world).length === 0, "the row's retirement");
      await Bun.sleep(DRAWN_MS);
      // Nothing reported how it ended, and nothing here stopped it: no terminal status is claimed.
      expect(world.endsOf(CALL)).toEqual([]);
      expect(toldGone(world)).toBe(1);
      expect(listed(world)).toEqual([]);
      expect(signalsIn(await said.rest())).toEqual([]);
      expect(world.logs.filter((line) => line.includes(SEEN_BY_WATCH))).toHaveLength(1);
      // What the command was is in no line of the log.
      expect(world.logs.join("\n")).not.toContain("sleep 0.05");
    } finally {
      endGroup();
    }
  });
});

test("a Stop of an interrupted command that has ended since signals nothing, says it is no longer running, and retires its row without calling it stopped", async () => {
  await inSessionScene(
    async (world) => {
      const shell = await runningInForeground(world, COUNTING);
      const endGroup = ownGroup(process, shell);
      try {
        const said = heard(shell);
        await said.until("ready");
        const row = taskRowId(world.emitted, CALL);
        await world.interrupt();
        endGroup();
        await shell.exited;
        // Ended since: the group is gone, and not its leader alone, before the Stop is pressed.
        await untilGroupGone(process, shell.pid);

        await world.stop(row, "stop-1");
        expect(replied(world, "stop-1")).toMatchObject({
          subtype: "error",
          error: "stop_task: the command is no longer running",
        });
        // The row was retired by the stop that found it gone, so the list sent after the refusal no longer holds it.
        expect(world.endsOf(CALL)).toEqual([]);
        expect(toldGone(world)).toBe(1);
        expect(listed(world)).toEqual([]);
        expect(signalsIn(await said.rest())).toEqual([]);
        expect(world.logs.filter((line) => line.includes(SEEN_BY_STOP))).toHaveLength(1);
        expect(world.logs.some((line) => line.includes(SEEN_BY_WATCH))).toBe(false);
      } finally {
        endGroup();
      }
    },
    { stopSettleMs: AGY_FIRST_MS },
  );
});

test("Stop on the call's row of a command agy says it left running after an interrupt signals its launch once and ends both its rows", async () => {
  await inSessionScene(async (world) => {
    const shell = await runningInForeground(world, YIELDING);
    const endGroup = ownGroup(process, shell);
    try {
      const said = heard(shell);
      await said.until("ready");
      await world.interrupt();
      // In the next turn `agy`'s transcript tells the task it made of that call: the call's row and the task's.
      await world.say("Is it still running?");
      world.tellRunning(STEP, YIELDING);
      await waitUntil(
        () =>
          world.emitted.some(
            (frame) => frame.subtype === "task_started" && frame.tool_use_id === taskOf(STEP),
          ),
        "the task's row",
      );
      const callRow = taskRowId(world.emitted, CALL);
      const taskRow = taskRowId(world.emitted, taskOf(STEP));
      expect(taskRow).not.toBe(callRow);
      expect(listed(world)).toEqual([callRow, taskRow]);

      await world.stop(callRow, "stop-1");
      expect(replied(world, "stop-1")).toMatchObject({ subtype: "success" });
      expect(isProcessRunning(shell.pid)).toBe(false);
      expect(world.endsOf(CALL)).toEqual(["stopped"]);
      expect(world.ends(STEP)).toEqual(["stopped"]);
      expect(listed(world)).toEqual([]);
      // One signal, though the launch was already watched for the interrupt and Stop named its other row.
      expect(signalsIn(await said.rest())).toHaveLength(1);
      await Bun.sleep(DRAWN_MS);
      expect(world.endsOf(CALL)).toEqual(["stopped"]);
      expect(world.ends(STEP)).toEqual(["stopped"]);
    } finally {
      endGroup();
    }
  });
});
