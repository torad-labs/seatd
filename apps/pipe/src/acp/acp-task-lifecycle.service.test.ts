import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  answerCall,
  beginCommand,
  beginTool,
  cardsOf,
  drawTranscriptResult,
  endsOf,
  leftRunningText,
  listedRows,
  resultsOf,
  rowsOf,
  SLEEP,
  STEP_A,
  STEP_B,
  STEP_LATER,
  sceneOf,
  taskName,
  tellTask,
} from "./_acp-task-lifecycle-scene.ts";
import { announce } from "./_acp-task-lifecycle-witness.ts";
import { wireObject } from "./acp-json.policy.ts";

/*
 * Which task a row is: one invocation is one record, whichever of its two rows or two names is used, and what
 * happens to one invocation never reaches another's row. Each test is a way a person was shown the wrong task.
 * What state a row is shown in is `acp-task-release.service.test.ts`.
 */

afterAll(endOwned);

test("a command agy leaves running is one invocation with a call row and a task row, tied by the witness", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });

  const [callRow] = rowsOf(scene, "call-a");
  const [taskRow] = rowsOf(scene, taskName(STEP_A));
  const record = scene.drawer.lifecycleOfRow(taskRow ?? "");
  expect(record).toMatchObject({
    callId: "call-a",
    sequence: 1,
    kind: "command",
    owner: "launch",
    phase: "released",
    alias: taskName(STEP_A),
    callRowId: callRow,
    taskRowId: taskRow,
  });
  expect(scene.drawer.lifecycleOfRow(callRow ?? "")).toBe(record);
  expect(scene.drawer.callOfTask(taskName(STEP_A))).toBe("call-a");
  // The call was answered, which is no end of the task: it stays listed, and was told none.
  expect(endsOf(scene, callRow ?? "")).toEqual(["completed"]);
  expect(endsOf(scene, taskRow ?? "")).toEqual([]);
  expect(listedRows(scene)).toEqual([taskRow ?? ""]);
});

test("a call id agy uses again is a call of its own, and neither invocation's end reaches the other's rows", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-again", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-again", text: leftRunningText(STEP_A, SLEEP) });
  const [firstTask] = rowsOf(scene, taskName(STEP_A));
  scene.drawer.completeExternalTask(taskName(STEP_A), { status: "completed", summary: "exit 0" });

  beginCommand(scene, { id: "call-again", step: STEP_LATER, command: SLEEP });
  answerCall(scene, { id: "call-again", text: leftRunningText(STEP_LATER, SLEEP) });

  // Desktop is drawn two calls and two results, each under an id of its own.
  expect(cardsOf(scene)).toEqual(["call-again", "call-again_r2"]);
  expect(resultsOf(scene)).toEqual(["call-again", "call-again_r2"]);
  const [secondTask] = rowsOf(scene, taskName(STEP_LATER));
  expect(secondTask).toBeDefined();
  expect(scene.drawer.lifecycleOfRow(secondTask ?? "")).toMatchObject({ callId: "call-again", sequence: 2 });
  expect(scene.drawer.lifecycleOfRow(firstTask ?? "")).toMatchObject({ sequence: 1, phase: "ended" });

  // The first command's end said again ends nothing of the second; the second's stop ends only the second.
  expect(
    scene.drawer.completeExternalTask(taskName(STEP_A), { status: "completed", summary: "exit 0" }),
  ).toBe(false);
  scene.drawer.endStoppedTask(taskName(STEP_LATER));
  expect(endsOf(scene, firstTask ?? "")).toEqual(["completed"]);
  expect(endsOf(scene, secondTask ?? "")).toEqual(["stopped"]);
  for (const callRow of [...rowsOf(scene, "call-again"), ...rowsOf(scene, "call-again_r2")]) {
    expect(endsOf(scene, callRow)).toEqual(["completed"]);
  }
  expect(
    scene.logs.some((line) => line.includes("task=call-again#2") && line.includes("call_id_reused")),
  ).toBe(true);
});

test("a call said again while it is still open is the same call", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  expect(cardsOf(scene)).toEqual(["call-a"]);
  expect(rowsOf(scene, "call-a")).toHaveLength(1);
});

test("a workflow run agy leaves running is one task of its kind, until agy answers its call", () => {
  const scene = sceneOf();
  const call = {
    toolCallId: "run-1",
    name: "run_workflow",
    rawInput: wireObject([["Description", "Audit"]]),
  };
  scene.drawer.onUpdate({ sessionUpdate: "tool_call", ...call }, "acp");
  drawTranscriptResult(scene, { id: "run-1", step: STEP_A });
  const [row] = rowsOf(scene, taskName(STEP_A));
  expect(listedRows(scene)).toEqual([row ?? ""]);
  expect(scene.drawer.taskToStop(row ?? "")).toMatchObject({ kind: "workflow" });
  scene.drawer.onAcpUpdateOutsideTurn({
    sessionUpdate: "tool_call_update",
    toolCallId: "run-1",
    status: "completed",
  });
  expect(endsOf(scene, row ?? "")).toEqual(["completed"]);
  expect(listedRows(scene)).toEqual([]);
});

test("a tool that is no command and prints agy's backgrounding words shows no task", () => {
  const scene = sceneOf();
  beginTool(scene, { id: "read-1", name: "read_file" });
  answerCall(scene, { id: "read-1", text: leftRunningText(STEP_A, SLEEP) });
  expect(rowsOf(scene, taskName(STEP_A))).toEqual([]);
  expect(resultsOf(scene)).toEqual(["read-1"]);
  expect(scene.logs.some((line) => line.includes("task_refused_not_a_launch"))).toBe(true);
});

test("a command whose output names a task the witness recorded for another call shows no task, and keeps its result", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: "cat build.log" });
  // call-b printed a log that holds agy's words for call-a's task.
  answerCall(scene, { id: "call-b", text: leftRunningText(STEP_A, SLEEP) });

  expect(rowsOf(scene, taskName(STEP_A))).toEqual([]);
  expect(resultsOf(scene)).toEqual(["call-b"]);
  expect(endsOf(scene, rowsOf(scene, "call-b")[0] ?? "")).toEqual(["completed"]);
  expect(endsOf(scene, rowsOf(scene, "call-a")[0] ?? "")).toEqual([]);
  expect(scene.logs.some((line) => line.includes("task_refused_witnessed_for_another"))).toBe(true);

  // call-a's own answer is what shows its task.
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
  expect(rowsOf(scene, taskName(STEP_A))).toHaveLength(1);
  expect(scene.drawer.callOfTask(taskName(STEP_A))).toBe("call-a");
});

test("a second call whose own result names a task that is already a call's owns a task of its own, and the first keeps the name", () => {
  const scene = sceneOf({ isWitnessed: false });
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: "cat build.log" });
  answerCall(scene, { id: "call-b", text: leftRunningText(STEP_A, SLEEP) });

  expect(rowsOf(scene, taskName(STEP_A))).toHaveLength(1);
  expect(scene.drawer.callOfTask(taskName(STEP_A))).toBe("call-a");
  expect(rowsOf(scene, `${taskName(STEP_A)}+call-b`)).toHaveLength(1);
  expect(scene.drawer.callOfTask(`${taskName(STEP_A)}+call-b`)).toBe("call-b");
  expect(
    scene.logs.some((line) => line.includes("task=call-b#1") && line.includes("task_owned_beside_another")),
  ).toBe(true);
});

test("a task agy tells in its transcript alone is tied to the call the witness recorded, whatever call was chosen for it", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP });
  // The transcript names task 5; the caller's choice of call for it is the wrong twin.
  tellTask(scene, { step: STEP_B, origin: "call-a" });
  expect(scene.drawer.callOfTask(taskName(STEP_B))).toBe("call-b");
  expect(scene.drawer.lifecycleOfRow(rowsOf(scene, taskName(STEP_B))[0] ?? "")).toMatchObject({
    callId: "call-b",
  });

  // A result drawn from the transcript for the wrong call draws nothing; for the task's own call it is its answer.
  drawTranscriptResult(scene, { id: "call-a", step: STEP_B });
  expect(resultsOf(scene)).toEqual([]);
  expect(endsOf(scene, rowsOf(scene, "call-a")[0] ?? "")).toEqual([]);
  drawTranscriptResult(scene, { id: "call-b", step: STEP_B });
  expect(resultsOf(scene)).toEqual(["call-b"]);
  expect(endsOf(scene, rowsOf(scene, "call-b")[0] ?? "")).toEqual(["completed"]);
  expect(rowsOf(scene, taskName(STEP_B))).toHaveLength(1);
});

test("a task two launches claimed, read from the transcript, is tied to no call and is still shown", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  // A second call's hook announces the very same task name.
  announce(scene, { names: ["call-other", taskName(STEP_A)], step: STEP_LATER });
  tellTask(scene, { step: STEP_A, origin: "call-a" });
  const [taskRow] = rowsOf(scene, taskName(STEP_A));
  expect(scene.drawer.lifecycleOfRow(taskRow ?? "")).toMatchObject({ hasCall: false, owner: "launch" });
  expect(scene.drawer.callOfTask(taskName(STEP_A))).toBeUndefined();
  expect(scene.drawer.lifecycleOfRow(rowsOf(scene, "call-a")[0] ?? "")).toMatchObject({ alias: undefined });
});

test("a task read from the transcript before its call answered is taken by that call when its own answer names it", () => {
  const scene = sceneOf({ isWitnessed: false });
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP });
  tellTask(scene, { step: STEP_B });
  const [taskRow] = rowsOf(scene, taskName(STEP_B));
  expect(scene.drawer.lifecycleOfRow(taskRow ?? "")).toMatchObject({ hasCall: false });

  answerCall(scene, { id: "call-b", text: leftRunningText(STEP_B, SLEEP) });
  expect(rowsOf(scene, taskName(STEP_B))).toEqual([taskRow ?? ""]);
  expect(scene.drawer.lifecycleOfRow(taskRow ?? "")).toMatchObject({
    callId: "call-b",
    hasCall: true,
    alias: taskName(STEP_B),
  });
});
