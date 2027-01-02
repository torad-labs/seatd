import { expect, test } from "bun:test";
import { taskRowId } from "./_acp-fake.ts";
import { listedRowsOf } from "./_acp-stop-frames.ts";
import {
  beganStep,
  endsOf,
  FIRST_STEP,
  type Line,
  loggedOf,
  messageStep,
  STRANGER,
  TASK_A,
  taskFrames,
  twoAlikeTasks,
} from "./_acp-wakeup-reports-scene.ts";

/*
 * How a one-shot timer of `agy`'s own scheduler ends. The timer sends its prompt once, when it fires, and
 * has no banner for it, so the message is known by its sender: the task `agy` described as a timer when it began.
 * A recurring schedule and a command run beside it and send the same words, which end neither them nor the timer.
 */

const PROMPT = "Check the build";
const TIMER = { name: "agy-sess-1/task-21", description: `Timer: 4m, Prompt: ${PROMPT}` };
const CRON = { name: "agy-sess-1/task-22", description: `Cron: 25 * * * *, Prompt: ${PROMPT}` };
const LATE_TIMER = { name: "agy-sess-1/task-23", description: `Timer: 30s, Prompt: ${PROMPT}` };
const LATE_CRON = { name: "agy-sess-1/task-24", description: `Cron: 0 * * * *, Prompt: ${PROMPT}` };
const CANCELLED = `Task id "${TIMER.name}" was canceled.`;
/** The steps before the messages: the two schedules beginning. */
const SCHEDULED_STEPS = 2;

type Scene = Awaited<ReturnType<typeof twoAlikeTasks>>;

function runningSchedules(scene: Scene): readonly string[] {
  const rows = listedRowsOf(scene.emitted);
  return [TIMER.name, CRON.name, TASK_A].filter((name) => rows.includes(taskRowId(scene.emitted, name)));
}

async function scheduled(): Promise<Scene> {
  const scene = await twoAlikeTasks();
  await scene.holdTurn();
  scene.wake.emit(beganStep(FIRST_STEP, TIMER));
  scene.wake.emit(beganStep(FIRST_STEP + 1, CRON));
  return scene;
}

const FIRING_STEP: number = FIRST_STEP + SCHEDULED_STEPS;

test("identical words from another sender do not fire the one-shot timer", async () => {
  const scene = await scheduled();
  try {
    const before = scene.emitted.length;
    const messages: readonly Line[] = [
      [CRON.name, `${PROMPT} (iteration 1)`],
      [CRON.name, PROMPT],
      [TASK_A, PROMPT],
      [undefined, PROMPT],
      [STRANGER, PROMPT],
    ];
    for (const [index, line] of messages.entries()) {
      scene.wake.emit(messageStep(FIRING_STEP + index, line));
      const label = JSON.stringify(line);
      const after = scene.emitted.slice(before);
      expect(endsOf(after, TIMER.name), label).toEqual([]);
      expect(endsOf(after, CRON.name), label).toEqual([]);
      expect(endsOf(after, TASK_A), label).toEqual([]);
      expect(runningSchedules(scene), label).toEqual([TIMER.name, CRON.name, TASK_A]);
    }
    expect(loggedOf(scene.logs)).toEqual(["unrecognized unrecognized", "report:completed unbound"]);
    expect(scene.logs.join("\n")).not.toContain(PROMPT);
  } finally {
    await scene.end();
  }
});

test.each([
  ["firing", [PROMPT, PROMPT, CANCELLED], "completed"],
  ["cancellation", [CANCELLED, PROMPT], "stopped"],
] as const)(
  "the timer's first %s is final, even after a replay or contrary message",
  async (_first, messages, outcome) => {
    const scene = await scheduled();
    try {
      const before = scene.emitted.length;
      for (const [index, message] of messages.entries()) {
        scene.wake.emit(messageStep(FIRING_STEP + index, [TIMER.name, message]));
        const after = scene.emitted.slice(before);
        const label = `step ${index}: ${message}`;
        expect(endsOf(after, TIMER.name), label).toEqual([outcome]);
        expect(endsOf(after, CRON.name), label).toEqual([]);
        expect(endsOf(after, TASK_A), label).toEqual([]);
        expect(runningSchedules(scene), label).toEqual([CRON.name, TASK_A]);
        expect(scene.logs, label).toEqual([]);
      }
    } finally {
      await scene.end();
    }
  },
);

test("a timer's firing tells Desktop what the timer was set to say", async () => {
  const scene = await twoAlikeTasks();
  try {
    await scene.holdTurn();
    scene.wake.emit(beganStep(FIRST_STEP, TIMER));
    scene.wake.emit(messageStep(FIRST_STEP + 1, [TIMER.name, PROMPT]));
    expect(taskFrames(scene.emitted, "task_notification", TIMER.name)).toEqual([
      expect.objectContaining({ status: "completed", summary: PROMPT }),
    ]);
  } finally {
    await scene.end();
  }
});

test("a firing read before its timer is known ends the timer when it appears, and a schedule's early message ends nothing", async () => {
  const scene = await twoAlikeTasks();
  try {
    await scene.holdTurn();
    scene.wake.emit(messageStep(FIRST_STEP, [LATE_TIMER.name, PROMPT]));
    scene.wake.emit(messageStep(FIRST_STEP + 1, [LATE_CRON.name, `${PROMPT} (iteration 1)`]));
    expect(loggedOf(scene.logs)).toEqual(["progress unbound", "progress unbound"]);

    scene.wake.emit(beganStep(FIRST_STEP + SCHEDULED_STEPS, LATE_TIMER));
    scene.wake.emit(beganStep(FIRST_STEP + SCHEDULED_STEPS + 1, LATE_CRON));
    const subtypes = (name: string): readonly unknown[] =>
      scene.emitted.filter((line) => line.tool_use_id === name).map((line) => line.subtype);
    expect(subtypes(LATE_TIMER.name)).toEqual(["task_started", "task_notification"]);
    expect(endsOf(scene.emitted, LATE_TIMER.name)).toEqual(["completed"]);
    expect(subtypes(LATE_CRON.name)).toEqual(["task_started"]);
    expect(listedRowsOf(scene.emitted).includes(taskRowId(scene.emitted, LATE_CRON.name))).toBe(true);
  } finally {
    await scene.end();
  }
});
