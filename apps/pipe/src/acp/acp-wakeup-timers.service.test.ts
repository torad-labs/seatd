import { expect, test } from "bun:test";
import { taskRowId } from "./_acp-fake.ts";
import {
  beganStep,
  endsOf,
  FIRST_STEP,
  type Line,
  loggedOf,
  messageStep,
  runningRows,
  STRANGER,
  TASK_A,
  taskFrames,
  twoAlikeTasks,
} from "./_acp-wakeup-reports-scene.ts";

/*
 * How a one-shot timer of `agy`'s own scheduler ends, as a table. The timer sends its prompt once, when it fires, and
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

type End = "completed" | "failed" | "stopped";

interface Row {
  readonly name: string;
  readonly messages: readonly Line[];
  /** The ends Desktop is told of the timer, in order; a timer left scheduled has none. */
  readonly timerEnds: readonly End[];
  /** What the log is told of messages that changed no task: `kind result` of each. */
  readonly logged?: readonly string[];
}

const TABLE: readonly Row[] = [
  {
    name: "the timer's own message is its firing, which ends it as completed",
    messages: [[TIMER.name, PROMPT]],
    timerEnds: ["completed"],
  },
  {
    name: "the firing read twice ends the timer once",
    messages: [
      [TIMER.name, PROMPT],
      [TIMER.name, PROMPT],
    ],
    timerEnds: ["completed"],
  },
  {
    name: "the same words from the recurring schedule and from a command end no one",
    messages: [
      [CRON.name, `${PROMPT} (iteration 1)`],
      [CRON.name, PROMPT],
      [TASK_A, PROMPT],
    ],
    timerEnds: [],
  },
  {
    name: "the same words from no one, or from a conversation, end no one",
    messages: [
      [undefined, PROMPT],
      [STRANGER, PROMPT],
    ],
    timerEnds: [],
    logged: ["unrecognized unrecognized", "report:completed unbound"],
  },
  {
    name: "a timer cancelled before it fires is stopped, and a firing read after that draws nothing",
    messages: [
      [TIMER.name, CANCELLED],
      [TIMER.name, PROMPT],
    ],
    timerEnds: ["stopped"],
  },
  {
    name: "a timer that fired stays completed when a cancel is read after",
    messages: [
      [TIMER.name, PROMPT],
      [TIMER.name, CANCELLED],
    ],
    timerEnds: ["completed"],
  },
];

for (const row of TABLE) {
  test(`a timer, a recurring schedule and two commands running: ${row.name}`, async () => {
    const scene = await twoAlikeTasks();
    try {
      await scene.holdTurn();
      scene.wake.emit(beganStep(FIRST_STEP, TIMER));
      scene.wake.emit(beganStep(FIRST_STEP + 1, CRON));
      const before = scene.emitted.length;
      let stepIndex = FIRST_STEP + SCHEDULED_STEPS;
      for (const line of row.messages) {
        scene.wake.emit(messageStep(stepIndex, line));
        stepIndex += 1;
      }
      const after = scene.emitted.slice(before);
      expect(endsOf(after, TIMER.name)).toEqual([...row.timerEnds]);
      expect(endsOf(after, CRON.name)).toEqual([]);
      expect(endsOf(after, TASK_A)).toEqual([]);
      const running = runningRows(scene.emitted);
      expect(running.includes(taskRowId(scene.emitted, TIMER.name))).toBe(row.timerEnds.length === 0);
      expect(running.includes(taskRowId(scene.emitted, CRON.name))).toBe(true);
      expect(running.includes(taskRowId(scene.emitted, TASK_A))).toBe(true);
      expect(loggedOf(scene.logs)).toEqual([...(row.logged ?? [])]);
      expect(scene.logs.join("\n")).not.toContain(PROMPT);
    } finally {
      await scene.end();
    }
  });
}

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
    expect(runningRows(scene.emitted).includes(taskRowId(scene.emitted, LATE_CRON.name))).toBe(true);
  } finally {
    await scene.end();
  }
});
