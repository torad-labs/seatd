import { expect, test } from "bun:test";
import { taskRowId } from "./_acp-fake.ts";
import {
  COMMAND,
  endsOf,
  FIRST_STEP,
  type Line,
  loggedOf,
  messageStep,
  runningRows,
  STRANGER,
  TASK_A,
  TASK_B,
  TASK_LATE,
  taskFrames,
  twoAlikeTasks,
  UNKNOWN_TASK,
} from "./_acp-wakeup-reports-scene.ts";
import { stringField } from "./acp-json.policy.ts";

/*
 * What `agy`'s `[Message]`s do to Desktop's task rows, as a table: two commands with the same words run in the
 * background, and each row of the table is the messages `agy` then writes and what Desktop is told of each task.
 * A message changes the task its names bind it to and no other, once; one that binds to none changes nothing and is
 * told to the log without a word of what it said.
 */

type End = "completed" | "failed" | "stopped";

interface Row {
  readonly name: string;
  readonly messages: readonly Line[];
  /** The ends Desktop is told of each task, in order; a task left running has none. */
  readonly ends: { readonly a: readonly End[]; readonly b: readonly End[] };
  /** The progress lines drawn for A after the messages began; none when left out. */
  readonly progressOfA?: readonly string[];
  /** What the log is told of messages that changed no task: `kind result` of each. */
  readonly logged?: readonly string[];
}

const banner = (task: string, said: string): string => `Task id "${task}" ${said}`;

const TABLE: readonly Row[] = [
  {
    name: "wording the bridge has never seen leaves its task running",
    messages: [[TASK_A, "Process group moved to a new cgroup; output continues."]],
    ends: { a: [], b: [] },
    progressOfA: ["Process group moved to a new cgroup; output continues."],
  },
  {
    name: "a still-running nudge is progress of the task that sent it",
    messages: [[TASK_A, `Background command is still running after 600s: ${COMMAND}`]],
    ends: { a: [], b: [] },
    progressOfA: [`Background command is still running after 600s: ${COMMAND}`],
  },
  {
    name: "a task's banner ends that task with exit code 0 as completed",
    messages: [[TASK_A, banner(TASK_A, "finished with result:\nCommand exited with code 0.")]],
    ends: { a: ["completed"], b: [] },
  },
  {
    name: "a task's banner with a non-zero exit code is its failure",
    messages: [[TASK_A, banner(TASK_A, "finished with result:\nCommand exited with code 3.")]],
    ends: { a: ["failed"], b: [] },
  },
  {
    name: "a task's cancel banner is its stop",
    messages: [[TASK_A, banner(TASK_A, "was canceled.")]],
    ends: { a: ["stopped"], b: [] },
  },
  {
    name: "two tasks with the same words each end by their own banner, in the order agy wrote them",
    messages: [
      [TASK_B, banner(TASK_B, "failed with result:\nBoom")],
      [TASK_A, banner(TASK_A, "finished.")],
    ],
    ends: { a: ["completed"], b: ["failed"] },
  },
  {
    name: "a banner read twice ends its task once",
    messages: [
      [TASK_A, banner(TASK_A, "finished.")],
      [TASK_A, banner(TASK_A, "finished.")],
    ],
    ends: { a: ["completed"], b: [] },
  },
  {
    name: "a later banner of another outcome does not replace the end already drawn",
    messages: [
      [TASK_A, banner(TASK_A, "was canceled.")],
      [TASK_A, banner(TASK_A, "finished with result:\nCommand exited with code 0.")],
    ],
    ends: { a: ["stopped"], b: [] },
  },
  {
    name: "a nudge read after its task's end draws nothing more",
    messages: [
      [TASK_A, banner(TASK_A, "finished.")],
      [TASK_A, `Background command is still running after 600s: ${COMMAND}`],
    ],
    ends: { a: ["completed"], b: [] },
    progressOfA: [],
  },
  {
    name: "a banner quoted by another task is that task's words, not the named task's end",
    messages: [[TASK_B, banner(TASK_A, "finished.")]],
    ends: { a: [], b: [] },
    progressOfA: [],
  },
  {
    name: "a banner for a task no row answers to changes no row and is kept for that task alone",
    messages: [[UNKNOWN_TASK, banner(UNKNOWN_TASK, "finished.")]],
    ends: { a: [], b: [] },
    logged: ["exit:completed held"],
  },
  {
    name: "a report from a conversation no row is bound to changes no row",
    messages: [[STRANGER, `Finished reviewing ${COMMAND}.`]],
    ends: { a: [], b: [] },
    logged: ["report:completed unbound"],
  },
  {
    name: "a message that names no one changes no row",
    messages: [[undefined, `Nightly summary of ${COMMAND} is ready.`]],
    ends: { a: [], b: [] },
    logged: ["unrecognized unrecognized"],
  },
];
for (const row of TABLE) {
  test(`two alike tasks running: ${row.name}`, async () => {
    const scene = await twoAlikeTasks();
    try {
      const before = scene.emitted.length;
      let stepIndex = FIRST_STEP;
      for (const line of row.messages) {
        scene.wake.emit(messageStep(stepIndex, line));
        stepIndex += 1;
      }
      const after = scene.emitted.slice(before);
      expect(endsOf(after, TASK_A)).toEqual([...row.ends.a]);
      expect(endsOf(after, TASK_B)).toEqual([...row.ends.b]);
      const running = runningRows(scene.emitted);
      expect(running.includes(taskRowId(scene.emitted, TASK_A))).toBe(row.ends.a.length === 0);
      expect(running.includes(taskRowId(scene.emitted, TASK_B))).toBe(row.ends.b.length === 0);
      const drawn = taskFrames(after, "task_progress", TASK_A).map((line) => line.summary);
      expect(drawn).toEqual([...(row.progressOfA ?? [])]);
      expect(loggedOf(scene.logs)).toEqual([...(row.logged ?? [])]);
      expect(scene.logs.join("\n")).not.toContain(COMMAND);
      expect(scene.logs.join("\n")).not.toContain("task-");
    } finally {
      await scene.end();
    }
  });
}

test("an end read before its task is known is drawn for that task when it appears, and for no other", async () => {
  const scene = await twoAlikeTasks();
  try {
    await scene.holdTurn();
    scene.wake.emit(messageStep(FIRST_STEP, [TASK_LATE, banner(TASK_LATE, "failed with result:\nBoom")]));
    expect(scene.emitted.some((line) => line.tool_use_id === TASK_LATE)).toBe(false);
    expect(loggedOf(scene.logs)).toEqual(["exit:failed held"]);

    scene.wake.emit({
      kind: "tool_result",
      stepIndex: FIRST_STEP + 1,
      status: "RUNNING",
      content: `Tool is running as a background task with task id: ${TASK_LATE}\nTask Description: ${COMMAND}`,
      backgroundTaskId: TASK_LATE,
      backgroundDescription: COMMAND,
    });
    const frames = scene.emitted
      .filter((line) => line.tool_use_id === TASK_LATE)
      .map((line) => [line.subtype, stringField(line, "status")]);
    expect(frames).toEqual([
      ["task_started", undefined],
      ["task_notification", "failed"],
    ]);
    expect(endsOf(scene.emitted, TASK_A)).toEqual([]);
    expect(endsOf(scene.emitted, TASK_B)).toEqual([]);

    // The task's banner read again, in its place after the task began, is a repeat.
    scene.wake.emit(messageStep(FIRST_STEP + 2, [TASK_LATE, banner(TASK_LATE, "failed with result:\nBoom")]));
    expect(endsOf(scene.emitted, TASK_LATE)).toEqual(["failed"]);
    expect(loggedOf(scene.logs)).toEqual(["exit:failed held"]);
  } finally {
    await scene.end();
  }
});
