import { afterAll, expect, test } from "bun:test";
import { endOwned } from "./_acp-owned-processes.ts";
import {
  answerCall,
  beginCommand,
  beginTool,
  endsOf,
  leftRunningText,
  listedRows,
  resultsOf,
  rowsOf,
  SLEEP,
  STEP_A,
  STEP_B,
  STEP_C,
  STEP_D,
  sceneOf,
  TURN_CANCELLED,
  TURN_END,
  taskName,
  tellTask,
} from "./_acp-task-lifecycle-scene.ts";
import { announce } from "./_acp-task-lifecycle-witness.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";

/*
 * What state a person is shown a task in: a stop made on either of an invocation's rows is that invocation's, an
 * interrupt is no end, Desktop is told work is in the background only when `agy` released it, and what a task is
 * comes from its call. Which task a row is: `acp-task-lifecycle.service.test.ts`.
 */

afterAll(endOwned);

/** `agy`'s words for a timer it set. */
const TIMER_WORDS = "Timer: 4m, Prompt: not a schedule";
/** A diagnostic line, with nothing in it but ids and fixed words. */
const LINE_SHAPE =
  /^seatd-pipe: task-lifecycle request=\S+ generation=[a-f0-9]{32}\.\d+ task=\S+ kind=[\w-]+ owner=[\w-]+ outcome=\w+$/u;
const GENERATION = / generation=[a-f0-9]{32}\.\d+/u;

/** A diagnostic line without its fixed start and its connection's generation. */
function saidOf(line: string): string {
  return line.replace("seatd-pipe: task-lifecycle ", "").replace(GENERATION, "");
}

test("a stop seen on the call's row ends the task agy left of that call as stopped too", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  tellTask(scene, { step: STEP_A });
  const [callRow] = rowsOf(scene, "call-a");
  const [taskRow] = rowsOf(scene, taskName(STEP_A));
  expect(scene.drawer.lifecycleOfRow(callRow ?? "")).toBe(scene.drawer.lifecycleOfRow(taskRow ?? ""));

  // Desktop stopped the call's row, and its command was seen to end. The task has no result to wait for and ends
  // there; the call's result is still to come, and its row ends with it.
  scene.drawer.endStoppedTask("call-a");
  expect(endsOf(scene, taskRow ?? "")).toEqual(["stopped"]);
  expect(endsOf(scene, callRow ?? "")).toEqual([]);
  answerCall(scene, { id: "call-a", text: "exit 143", status: "failed" });
  expect(endsOf(scene, callRow ?? "")).toEqual(["stopped"]);
  expect(endsOf(scene, taskRow ?? "")).toEqual(["stopped"]);
});

test.each([
  { said: "completed", reads: "completed" },
  { said: "failed", reads: "failed" },
] as const)(
  "a command agy left running ends its task's row at agy's $said for its call, while agy's step goes on, and agy's later notice of the task adds no end",
  ({ said, reads }) => {
    const scene = sceneOf();
    beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
    answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
    const taskRow = rowsOf(scene, taskName(STEP_A))[0] ?? "";
    expect(listedRows(scene)).toEqual([taskRow]);

    // The turn is still open: agy's step thinks on, and the call's own end is the command's.
    answerCall(scene, { id: "call-a", text: "exit", status: said });
    expect(endsOf(scene, taskRow)).toEqual([reads]);
    expect(listedRows(scene)).toEqual([]);
    const notice = { status: said, summary: "exit" } as const;
    expect(scene.drawer.completeExternalTask(taskName(STEP_A), notice)).toBe(false);
    expect(endsOf(scene, taskRow)).toEqual([reads]);
  },
);

test("agy's word that only says again a call was left running ends nothing", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
  const taskRow = rowsOf(scene, taskName(STEP_A))[0] ?? "";
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, SLEEP) });
  expect(endsOf(scene, taskRow)).toEqual([]);
  expect(listedRows(scene)).toEqual([taskRow]);
});

test("a pending stop of the task and a failed call do not prove the command ended", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  tellTask(scene, { step: STEP_A });
  scene.drawer.noteStopPending(taskName(STEP_A));
  answerCall(scene, { id: "call-a", text: "exit 143", status: "failed" });
  const row = rowsOf(scene, "call-a")[0] ?? "";
  expect(endsOf(scene, row)).toEqual([]);
  expect(listedRows(scene)).toContain(row);
  expect(scene.drawer.taskToStop(row)).toMatchObject({ kind: "command" });
});

test("an interrupt tells a running command no end: it stays listed, and agy's own word is its end", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  const [callRow] = rowsOf(scene, "call-a");
  scene.drawer.endTurn(TURN_CANCELLED);

  expect(resultsOf(scene)).toEqual(["call-a"]);
  expect(endsOf(scene, callRow ?? "")).toEqual([]);
  expect(listedRows(scene)).toEqual([callRow ?? ""]);
  expect(scene.drawer.lifecycleOfRow(callRow ?? "")).toMatchObject({ phase: "unconfirmed" });
  // Nothing shows it still runs, so it is not work that could end a later turn at its reply.
  expect(scene.drawer.hasBackgroundWork()).toBe(false);
  const said = scene.frames.findLast((frame) => frame.subtype === "task_progress");
  expect(stringField(said, "task_id")).toBe(callRow ?? "");
  expect(stringField(said, "summary")).toContain("not seen to end");

  // `agy` then says the command was cancelled: that is its end, told once.
  scene.drawer.onAcpUpdateOutsideTurn({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-a",
    status: "cancelled",
  });
  expect(endsOf(scene, callRow ?? "")).toEqual(["stopped"]);
  expect(listedRows(scene)).toEqual([]);
});

test("a turn that ends by itself over an open command tells it no end either: it stays listed, and agy's own word is its end", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  const [callRow] = rowsOf(scene, "call-a");
  scene.drawer.endTurn(TURN_END);

  expect(endsOf(scene, callRow ?? "")).toEqual([]);
  // Desktop infers an end for every foreground row at the result. The list naming this row must come first.
  const listAt = scene.frames.findLastIndex((frame) => frame.subtype === "background_tasks_changed");
  expect(listAt).toBeGreaterThan(-1);
  expect(listAt).toBeLessThan(scene.frames.findIndex((frame) => frame.type === "result"));
  expect(listedRows(scene)).toEqual([callRow ?? ""]);
  expect(scene.drawer.lifecycleOfRow(callRow ?? "")).toMatchObject({ phase: "unconfirmed" });
  expect(scene.drawer.hasBackgroundWork()).toBe(false);
  const said = scene.frames.findLast((frame) => frame.subtype === "task_progress");
  expect(stringField(said, "task_id")).toBe(callRow ?? "");
  expect(stringField(said, "summary")).toContain("not seen to end");
  expect(stringField(said, "summary")).not.toContain("interrupted");

  scene.drawer.onAcpUpdateOutsideTurn({
    sessionUpdate: "tool_call_update",
    toolCallId: "call-a",
    status: "completed",
  });
  expect(endsOf(scene, callRow ?? "")).toEqual(["completed"]);
  expect(listedRows(scene)).toEqual([]);
});

test("a turn that ends in an error over an open command says nothing of that command here: its row is for whoever carries it", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  const [callRow] = rowsOf(scene, "call-a");
  const drawn = scene.frames.filter((frame) => frame.subtype === "task_progress").length;
  scene.drawer.endTurn({ ...TURN_END, stopReason: undefined, error: "agy is gone" });

  expect(endsOf(scene, callRow ?? "")).toEqual([]);
  expect(listedRows(scene)).toEqual([]);
  expect(scene.frames.filter((frame) => frame.subtype === "task_progress")).toHaveLength(drawn);
  expect(scene.drawer.lifecycleOfRow(callRow ?? "")).toMatchObject({ phase: "foreground" });
});

test("Desktop is told work is in the background only when agy released it, and asking moves nothing", () => {
  const scene = sceneOf();
  beginCommand(scene, { id: "call-a", step: STEP_A, command: SLEEP });
  beginCommand(scene, { id: "call-b", step: STEP_B, command: SLEEP });
  answerCall(scene, { id: "call-b", text: leftRunningText(STEP_B, SLEEP) });
  const before = scene.frames.length;

  expect(scene.drawer.backgroundingOf({ requestId: "r1", toolUseId: "call-a" })).toMatchObject({
    isReleased: false,
  });
  expect(scene.drawer.backgroundingOf({ requestId: "r2", toolUseId: taskName(STEP_B) })).toEqual({
    isReleased: true,
    reason: "",
    hasTask: true,
  });
  // One call is still in the foreground, so "everything" is not in the background.
  expect(scene.drawer.backgroundingOf({ requestId: "r3", toolUseId: undefined }).isReleased).toBe(false);
  expect(scene.drawer.backgroundingOf({ requestId: "r4", toolUseId: "nothing" })).toEqual({
    isReleased: false,
    reason: "no such task is running",
    hasTask: false,
  });
  expect(scene.drawer.backgroundTasks("call-a")).toBe(false);

  // Nothing was drawn and no row was changed: the foreground call is still not listed.
  expect(scene.frames).toHaveLength(before);
  expect(listedRows(scene)).toEqual(rowsOf(scene, taskName(STEP_B)));
  expect(scene.logs.map(saidOf)).toEqual([
    "request=r1 task=call-a#1 kind=command owner=launch outcome=backgrounding_refused_not_released",
    "request=r2 task=call-b#1 kind=command owner=launch outcome=backgrounding_confirmed",
    "request=r3 task=- kind=- owner=- outcome=backgrounding_refused_not_released",
    "request=r4 task=- kind=- owner=- outcome=backgrounding_refused_no_task",
    "request=- task=call-a#1 kind=command owner=launch outcome=backgrounding_refused_not_released",
  ]);
});

test("a command described as a timer is a command, and a schedule's task takes its kind from its call's arguments", () => {
  const scene = sceneOf({ isWitnessed: false });
  beginCommand(scene, { id: "call-a", step: STEP_A, command: TIMER_WORDS });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, TIMER_WORDS) });
  const [commandRow] = rowsOf(scene, taskName(STEP_A));
  expect(scene.drawer.taskToStop(commandRow ?? "")).toMatchObject({
    kind: "command",
    taskId: taskName(STEP_A),
  });
  expect(scene.drawer.scheduleKindOf(taskName(STEP_A))).toBeUndefined();

  const cron = wireObject([
    ["Prompt", "Check the build"],
    ["CronExpression", "0 3 * * *"],
  ]);
  beginTool(scene, { id: "sched-1", name: "schedule", rawInput: cron });
  beginTool(scene, { id: "sched-2", name: "schedule", rawInput: wireObject([["Prompt", "Once"]]) });
  // `agy` describes both the same way here: the description decides nothing.
  tellTask(scene, { step: STEP_C, origin: "sched-1", description: "a task" });
  tellTask(scene, { step: STEP_D, origin: "sched-2", description: "a task" });
  expect(scene.drawer.scheduleKindOf(taskName(STEP_C))).toBe("cron");
  expect(scene.drawer.scheduleKindOf(taskName(STEP_D))).toBe("timer");
  expect(scene.drawer.taskToStop(rowsOf(scene, taskName(STEP_C))[0] ?? "")).toMatchObject({
    kind: "native_schedule",
  });
  expect(scene.drawer.lifecycleOfRow(rowsOf(scene, taskName(STEP_D))[0] ?? "")).toMatchObject({
    owner: "native_schedule",
  });
});

test("a task no call or launch is known for is a schedule when agy's own words say so, and a launch's name never is", () => {
  const scene = sceneOf();
  // Read from the transcript with no call drawn for either: the witness recorded a launch for the second alone.
  tellTask(scene, { step: STEP_C, description: TIMER_WORDS });
  announce(scene, { names: ["call-elsewhere", taskName(STEP_D)], step: STEP_D });
  tellTask(scene, { step: STEP_D, description: TIMER_WORDS });

  expect(scene.drawer.taskToStop(rowsOf(scene, taskName(STEP_C))[0] ?? "")).toMatchObject({
    kind: "native_schedule",
  });
  expect(scene.drawer.taskToStop(rowsOf(scene, taskName(STEP_D))[0] ?? "")).toMatchObject({
    kind: "command",
    taskId: taskName(STEP_D),
  });
});

test("no diagnostic line holds a command line, a description or a result", () => {
  const scene = sceneOf();
  // A word found nowhere else, in a command line that is the description and the result too.
  const marker = "only-in-the-command-7f3a";
  const told = `curl --user-agent ${marker} https://example.test`;
  beginCommand(scene, { id: "call-a", step: STEP_A, command: told });
  answerCall(scene, { id: "call-a", text: leftRunningText(STEP_A, told) });
  beginCommand(scene, { id: "call-a", step: STEP_B, command: told });
  scene.drawer.backgroundingOf({ requestId: "r1", toolUseId: undefined });
  scene.drawer.endTurn(TURN_CANCELLED);
  scene.drawer.completeExternalTask(taskName(STEP_A), { status: "failed", summary: told });

  expect(scene.logs.map(saidOf)).toEqual([
    "request=- task=call-a#2 kind=command owner=launch outcome=call_id_reused",
    "request=r1 task=- kind=- owner=- outcome=backgrounding_refused_not_released",
    "request=- task=call-a#2 kind=command owner=launch outcome=interrupted_exit_unconfirmed",
  ]);
  for (const line of scene.logs) {
    expect(line).toMatch(LINE_SHAPE);
    expect(line).not.toContain(marker);
  }
});
