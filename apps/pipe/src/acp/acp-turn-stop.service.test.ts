import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  answerCall,
  beginCommand,
  endsOf,
  rowsOf,
  SLEEP,
  STEP_A,
  STEP_B,
  STEP_C,
  STEP_LATER,
  sceneOf,
  taskName,
  tellTask,
} from "./_acp-task-lifecycle-scene.ts";
import { announce, launchToken, tokenOf } from "./_acp-task-lifecycle-witness.ts";

/*
 * Which launch and which rows a Desktop Stop is of. A command `agy` left running is shown as two rows, its call's and
 * its task's, and Stop may be pressed on either: both name the one launch, by the token the hook gave it, and the
 * stop's mark and its end reach both. Two rows are tied only by the invocation's own record, never by a command line
 * or a name that looks alike; and a launch is never found by the id Desktop knows a row by. The witness is a real
 * folder, written as the hook writes it (`_acp-task-lifecycle-witness.ts`).
 */

afterAll(endOwned);

/** The one row Desktop was shown for a tool use. */
function rowOf(scene: Parameters<typeof rowsOf>[0], toolUseId: string): string {
  return rowsOf(scene, toolUseId)[0] ?? "";
}

test("Stop on the call's row and on its task's row name one launch, bound while the call was in the foreground", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  const callRow = rowOf(scene, "call-a");
  const launch = launchToken(scene, STEP_A);
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({ kind: "command", taskId: "call-a", launch });

  tellTask(scene, { step: STEP_A });
  const taskRow = rowOf(scene, taskName(STEP_A));
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({ kind: "command", taskId: "call-a", launch });
  expect(scene.drawer.taskToStop(taskRow)).toMatchObject({
    kind: "command",
    taskId: taskName(STEP_A),
    launch,
  });
});

test("a launch bound to its invocation stays that invocation's when its call id is used again", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-x", step: STEP_A, command: SLEEP });
  const firstRow = rowOf(scene, "call-x");
  expect(scene.drawer.taskToStop(firstRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
  tellTask(scene, { step: STEP_A });

  // The id now names two launches in the witness's record; the first invocation's was bound before it did.
  beginCommand(scene, { id: "call-x", step: STEP_B, command: SLEEP });
  expect(tokenOf(scene, "call-x")).toBe("ambiguous");
  expect(scene.drawer.taskToStop(firstRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
  expect(scene.drawer.taskToStop(rowOf(scene, taskName(STEP_A)))).toMatchObject({
    launch: launchToken(scene, STEP_A),
  });
});

test("a call that bears the id Desktop knows another call by is not that call: each row names its own launch", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-a", text: "done" });
  // `agy` uses the id again, which Desktop knows by `call-a_r2`; and then a call of `agy`'s own bears that very id.
  beginCommand(scene, { id: "call-a", step: STEP_B, command: SLEEP });
  beginCommand(scene, { id: "call-a_r2", step: STEP_C, command: SLEEP });
  const againRow = rowOf(scene, "call-a_r2");
  const genuineRow = rowOf(scene, "call-a_r2_r1");

  // The call used again has no task name yet, and its id names two launches: no launch is taken for it, and never
  // the one recorded under the id Desktop knows it by, which is the other call's.
  expect(tokenOf(scene, "call-a_r2")).toBe(launchToken(scene, STEP_C));
  expect(scene.drawer.taskToStop(againRow)).toMatchObject({ taskId: "call-a_r2", launch: undefined });
  expect(scene.drawer.taskToStop(genuineRow)).toMatchObject({
    taskId: "call-a_r2_r1",
    launch: launchToken(scene, STEP_C),
  });

  tellTask(scene, { step: STEP_B });
  expect(scene.drawer.taskToStop(againRow)).toMatchObject({ launch: launchToken(scene, STEP_B) });
  expect(scene.drawer.taskToStop(genuineRow)).toMatchObject({ launch: launchToken(scene, STEP_C) });
});

test("one launch recorded for two invocations is neither's: both Stops are refused, and stay refused", () => {
  const scene = sceneOf();
  // The witness's record names one launch under both calls' ids, and no launch of the second call's own.
  announce(scene, { names: ["call-a", taskName(STEP_A), "call-b"], step: STEP_A });
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP, isAnnounced: false });
  expect(scene.drawer.taskToStop(rowOf(scene, "call-a"))).toMatchObject({
    launch: launchToken(scene, STEP_A),
  });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP, isAnnounced: false });

  expect(scene.drawer.taskToStop(rowOf(scene, "call-b"))).toMatchObject({ launch: "conflict" });
  expect(scene.drawer.taskToStop(rowOf(scene, "call-a"))).toMatchObject({ launch: "conflict" });
  // A launch recorded for the second call afterwards gives neither its launch back.
  announce(scene, { names: ["call-b", taskName(STEP_B)], step: STEP_B });
  expect(scene.drawer.taskToStop(rowOf(scene, "call-b"))).toMatchObject({ launch: "conflict" });
  expect(scene.logs.filter((line) => line.includes("outcome=launch_binding_conflict"))).toHaveLength(2);
});

test("a task's name that a second launch comes to claim leaves both rows bound to the launch their own call was announced with", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  tellTask(scene, { step: STEP_A });
  const callRow = rowOf(scene, "call-a");
  const taskRow = rowOf(scene, taskName(STEP_A));
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
  // Another call's hook then announces the very same task name: the call's own id still tells which launch is its.
  announce(scene, { names: ["call-other", taskName(STEP_A)], step: STEP_LATER });

  expect(scene.drawer.taskToStop(taskRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({ launch: launchToken(scene, STEP_A) });
});

test("for a call id used again, Stop on either row of the new command names that command's launch, by its task's name alone", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-x", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-x", text: "done" });
  const earlierRow = rowOf(scene, "call-x");

  // `agy` uses the id again; Desktop knows the new call by an id of its own, which no launch is recorded under.
  beginCommand(scene, { id: "call-x", step: STEP_B, command: SLEEP });
  const callRow = rowOf(scene, "call-x_r2");
  // Before `agy` names its task, nothing says which of the id's two launches is this call's.
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({ taskId: "call-x_r2", launch: undefined });

  tellTask(scene, { step: STEP_B });
  const taskRow = rowOf(scene, taskName(STEP_B));
  expect(scene.drawer.taskToStop(callRow)).toMatchObject({ launch: launchToken(scene, STEP_B) });
  expect(scene.drawer.taskToStop(taskRow)).toMatchObject({ launch: launchToken(scene, STEP_B) });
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
  { said: "failed", reads: [], ends: ["stopped"] },
  { said: "completed", reads: ["completed"], ends: ["completed"] },
] as const)(
  "after a Stop this session signalled on the call, a task report of $said ends the task once: a failure as stopped once the stop sees the group gone, a success as completed",
  ({ said, reads, ends }) => {
    const scene = sceneOf();
    beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
    tellTask(scene, { step: STEP_A });
    scene.drawer.noteStopPending("call-a");

    scene.drawer.completeExternalTask(taskName(STEP_A), { status: said, summary: "exit" });
    expect(endsOf(scene, rowOf(scene, taskName(STEP_A)))).toEqual(reads);
    scene.drawer.endStoppedTask(taskName(STEP_A));
    expect(endsOf(scene, rowOf(scene, taskName(STEP_A)))).toEqual(ends);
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
  expect(scene.drawer.taskToStop(taskRow)).toMatchObject({ taskId: taskName(STEP_A), launch: undefined });

  scene.drawer.endStoppedTask(taskName(STEP_A));
  answerCall(scene, { id: "call-a", text: "exit 1", status: "failed" });
  answerCall(scene, { id: "call-b", text: "exit 0" });
  expect(endsOf(scene, taskRow)).toEqual(["stopped"]);
  expect(endsOf(scene, rowOf(scene, "call-a"))).toEqual(["failed"]);
  expect(endsOf(scene, rowOf(scene, "call-b"))).toEqual(["completed"]);
});
