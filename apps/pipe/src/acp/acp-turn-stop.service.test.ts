import { expect, test } from "bun:test";
import {
  answerCall,
  beginCommand,
  endsOf,
  rowsOf,
  SLEEP,
  STEP_A,
  STEP_B,
  sceneOf,
  taskName,
  tellTask,
} from "./_acp-task-lifecycle-scene.ts";

/*
 * Which launch and which rows a Desktop Stop is of. A command `agy` left running is shown as two rows, its call's and
 * its task's, and Stop may be pressed on either: both name the one launch, and the stop's mark and its end reach both.
 * Two rows are tied only by the invocation's own record, never by a command line or a name that looks alike.
 */

/** The one row Desktop was shown for a tool use. */
function rowOf(scene: Parameters<typeof rowsOf>[0], toolUseId: string): string {
  return rowsOf(scene, toolUseId)[0] ?? "";
}

test("Stop on the call's row and on its task's row name one launch, by the task's name once agy gave it", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  const callRow = rowOf(scene, "call-a");
  // Still in the foreground: the call's own id is the only name its launch has.
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({
    kind: "command",
    taskId: "call-a",
    launchName: "call-a",
  });

  tellTask(scene, { step: STEP_A });
  const taskRow = rowOf(scene, taskName(STEP_A));
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({
    kind: "command",
    taskId: "call-a",
    launchName: taskName(STEP_A),
  });
  expect(scene.drawer.taskToStop(taskRow)).toMatchObject({
    kind: "command",
    taskId: taskName(STEP_A),
    launchName: taskName(STEP_A),
  });
});

test("for a call id used again, Stop on either row of the new command names that command's launch and never the bare id", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-x", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-x", text: "done" });
  const earlierRow = rowOf(scene, "call-x");

  // `agy` uses the id again; Desktop knows the new call by an id of its own, which no launch is recorded under.
  beginCommand(scene, { id: "call-x", step: STEP_B, command: SLEEP });
  const callRow = rowOf(scene, "call-x_r2");
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({ taskId: "call-x_r2", launchName: "call-x_r2" });

  tellTask(scene, { step: STEP_B });
  const taskRow = rowOf(scene, taskName(STEP_B));
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({ launchName: taskName(STEP_B) });
  expect(scene.drawer.taskToStop(taskRow)).toMatchObject({ launchName: taskName(STEP_B) });
  expect(scene.drawer.taskToStop(earlierRow)).toEqual({ kind: "not_found" });

  // The stop seen to take effect ends the new command's rows alone.
  scene.drawer.endStoppedTask("call-x_r2");
  answerCall(scene, { id: "call-x", text: "exit 143", status: "failed" });
  expect(endsOf(scene, callRow)).toEqual(["stopped"]);
  expect(endsOf(scene, taskRow)).toEqual(["stopped"]);
  expect(endsOf(scene, earlierRow)).toEqual(["completed"]);
});

test("a stop seen on the task's row ends it at once, and its call's row as stopped when agy answers the call", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  tellTask(scene, { step: STEP_A });
  const callRow = rowOf(scene, "call-a");
  const taskRow = rowOf(scene, taskName(STEP_A));

  scene.drawer.endStoppedTask(taskName(STEP_A));
  expect(endsOf(scene, taskRow)).toEqual(["stopped"]);
  // The call keeps its result: its row ends when `agy` gives it, as that stop whatever `agy` calls it.
  expect(endsOf(scene, callRow)).toEqual([]);
  answerCall(scene, { id: "call-a", text: "exit 0" });
  expect(endsOf(scene, callRow)).toEqual(["stopped"]);
  expect(endsOf(scene, taskRow)).toEqual(["stopped"]);
});

test.each([
  { said: "failed", reads: "stopped" },
  { said: "completed", reads: "completed" },
] as const)(
  "a stop not seen to end, made on the call's row, makes the task's later $said read $reads",
  ({ said, reads }) => {
    const scene = sceneOf();
    beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
    tellTask(scene, { step: STEP_A });
    scene.drawer.noteStopPending("call-a");

    scene.drawer.completeExternalTask(taskName(STEP_A), { status: said, summary: "exit" });
    expect(endsOf(scene, rowOf(scene, taskName(STEP_A)))).toEqual([reads]);
  },
);

test("two commands of one command line are not each other's rows: a stop of one marks nothing of the other", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP });
  tellTask(scene, { step: STEP_A });
  tellTask(scene, { step: STEP_B });

  scene.drawer.endStoppedTask(taskName(STEP_A));
  answerCall(scene, { id: "call-a", text: "exit 143", status: "failed" });
  answerCall(scene, { id: "call-b", text: "exit 1", status: "failed" });
  scene.drawer.completeExternalTask(taskName(STEP_B), { status: "failed", summary: "exit 1" });

  expect(endsOf(scene, rowOf(scene, "call-a"))).toEqual(["stopped"]);
  expect(endsOf(scene, rowOf(scene, taskName(STEP_A)))).toEqual(["stopped"]);
  expect(endsOf(scene, rowOf(scene, "call-b"))).toEqual(["failed"]);
  expect(endsOf(scene, rowOf(scene, taskName(STEP_B)))).toEqual(["failed"]);
});

test("a task no call could be tied to is stopped by its own name alone, and no open call is taken for its row", () => {
  // No witness, and two commands open: nothing exact says which call the task is of.
  const scene = sceneOf({ isWitnessed: false });
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP });
  tellTask(scene, { step: STEP_A });
  const taskRow = rowOf(scene, taskName(STEP_A));
  expect(scene.drawer.taskToStop(taskRow)).toMatchObject({
    taskId: taskName(STEP_A),
    launchName: taskName(STEP_A),
  });

  scene.drawer.endStoppedTask(taskName(STEP_A));
  answerCall(scene, { id: "call-a", text: "exit 1", status: "failed" });
  answerCall(scene, { id: "call-b", text: "exit 0" });
  expect(endsOf(scene, taskRow)).toEqual(["stopped"]);
  expect(endsOf(scene, rowOf(scene, "call-a"))).toEqual(["failed"]);
  expect(endsOf(scene, rowOf(scene, "call-b"))).toEqual(["completed"]);
});
