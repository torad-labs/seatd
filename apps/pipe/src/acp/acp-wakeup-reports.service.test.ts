import { expect, test } from "bun:test";
import { taskRowId } from "./_acp-fake.ts";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import {
  COMMAND,
  endsOf,
  FIRST_STEP,
  loggedOf,
  messageStep,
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
 * Two commands of the same words run beside each other. A message changes the row its names bind it to,
 * once; one that binds to neither is diagnosed without exposing the command or task id.
 */

const banner = (task: string, said: string): string => `Task id "${task}" ${said}`;
const NUDGE = `Background command is still running after 600s: ${COMMAND}`;

type Scene = Awaited<ReturnType<typeof twoAlikeTasks>>;

function observed(
  scene: Scene,
  before: number,
): {
  readonly a: readonly unknown[];
  readonly b: readonly unknown[];
  readonly running: readonly string[];
  readonly progress: readonly unknown[];
} {
  const after = scene.emitted.slice(before);
  const running = listedRowsOf(scene.emitted);
  return {
    a: endsOf(after, TASK_A),
    b: endsOf(after, TASK_B),
    running: [TASK_A, TASK_B].filter((name) => running.includes(taskRowId(scene.emitted, name))),
    progress: taskFrames(after, "task_progress", TASK_A).map((line) => line.summary),
  };
}

const BOTH: ReturnType<typeof observed> = { a: [], b: [], running: [TASK_A, TASK_B], progress: [] };

test("progress leaves both tasks running; only the named task ends, once, despite later messages", async () => {
  const scene = await twoAlikeTasks();
  try {
    const before = scene.emitted.length;
    const moved = "Process group moved to a new cgroup; output continues.";
    scene.wake.emit(messageStep(FIRST_STEP, [TASK_A, moved]));
    expect(observed(scene, before)).toEqual({ ...BOTH, progress: [moved] });
    scene.wake.emit(messageStep(FIRST_STEP + 1, [TASK_A, NUDGE]));
    expect(observed(scene, before)).toEqual({ ...BOTH, progress: [moved, NUDGE] });

    const ending = scene.emitted.length;
    let step = FIRST_STEP + 2;
    const finished = banner(TASK_A, "finished.");
    for (const message of [finished, finished, NUDGE]) {
      scene.wake.emit(messageStep(step, [TASK_A, message]));
      expect(observed(scene, ending), `step ${step}: ${message}`).toEqual({
        a: ["completed"],
        b: [],
        running: [TASK_B],
        progress: [],
      });
      step += 1;
    }
    expect(scene.logs).toEqual([]);
  } finally {
    await scene.end();
  }
});

test("the first terminal banner fixes the outcome of its own task", async () => {
  const exits = [
    ["finished with result:\nCommand exited with code 0.", "completed"],
    ["finished with result:\nCommand exited with code 3.", "failed"],
    ["was canceled.", "stopped"],
  ] as const;
  for (const [message, outcome] of exits) {
    const scene = await twoAlikeTasks();
    try {
      const before = scene.emitted.length;
      const expected = { a: [outcome], b: [], running: [TASK_B], progress: [] };
      scene.wake.emit(messageStep(FIRST_STEP, [TASK_A, banner(TASK_A, message)]));
      expect(observed(scene, before), message).toEqual(expected);
      const later = banner(TASK_A, "finished with result:\nCommand exited with code 0.");
      scene.wake.emit(messageStep(FIRST_STEP + 1, [TASK_A, later]));
      expect(observed(scene, before), message).toEqual(expected);
      expect(scene.logs, message).toEqual([]);
    } finally {
      await scene.end();
    }
  }
});

test("unbound messages leave both rows unchanged and log only the disposition", async () => {
  const messages = [
    [UNKNOWN_TASK, banner(UNKNOWN_TASK, "finished."), "exit:completed held"],
    [STRANGER, `Finished reviewing ${COMMAND}.`, "report:completed unbound"],
    [undefined, `Nightly summary of ${COMMAND} is ready.`, "unrecognized unrecognized"],
  ] as const;
  for (const [sender, content, disposition] of messages) {
    const scene = await twoAlikeTasks();
    try {
      const before = scene.emitted.length;
      scene.wake.emit(messageStep(FIRST_STEP, [sender, content]));
      expect(observed(scene, before), disposition).toEqual(BOTH);
      expect(loggedOf(scene.logs), disposition).toEqual([disposition]);
      expect(scene.logs.join("\n"), disposition).not.toContain(COMMAND);
      expect(scene.logs.join("\n"), disposition).not.toContain("task-");
    } finally {
      await scene.end();
    }
  }
});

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
