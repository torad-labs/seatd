import { expect, test } from "bun:test";
import {
  createBackgroundingAgy,
  createFakeWakeupPort,
  runTranscriptWakeupScenario,
  taskEventsOf,
} from "./_acp-backgrounding-scene.ts";
import { agyAtWork } from "./_acp-driver-tells.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
  type SessionHarness,
  taskRowId,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, WakeupTranscriptStep } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/** The step in which `agy` calls its command: the command's result, and so its task, is the next. */
const CALL_STEP = 1235;

test("a turn agy begins when its background command ends is drawn and kept, and the command's row follows it to its end", async () => {
  const { harness, resultsAfterStray } = await runTranscriptWakeupScenario();
  expect(resultsAfterStray).toBe(1);
  const rowId = taskRowId(harness.emitted, "agy-sess-1/task-1235");
  expect(taskEventsOf(harness.emitted, rowId)).toEqual([
    expect.objectContaining(
      wireObject([
        ["subtype", "task_started"],
        ["tool_use_id", "agy-sess-1/task-1235"],
        ["task_type", "local_bash"],
        ["is_backgrounded", true],
        ["description", "Pushing dev to origin"],
      ]),
    ),
    expect.objectContaining(
      wireObject([
        ["subtype", "task_progress"],
        ["tool_use_id", "agy-sess-1/task-1235"],
        ["description", "Pushing dev to origin"],
        ["summary", "Background command is still running after 600s: git push origin dev"],
      ]),
    ),
    expect.objectContaining(
      wireObject([
        ["subtype", "task_notification"],
        ["tool_use_id", "agy-sess-1/task-1235"],
        ["status", "completed"],
      ]),
    ),
  ]);
  const stateChanges = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(stateChanges).toEqual(["running", "idle", "running", "idle"]);
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(2);
  expect(JSON.stringify(harness.emitted)).toContain("gh pr merge 75 --merge");
  expect(JSON.stringify(harness.emitted)).toContain("PR #75 is merged to main.");
  const transcriptAssistantTexts = harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((entry) => stringField(entry, "type") === "assistant")
    .map((entry) => JSON.stringify(entry));
  expect(transcriptAssistantTexts.some((entry) => entry.includes("PR #75 is merged to main."))).toBe(true);
  const sessionId = harness.records.at(-1)?.sessionId ?? "";
  expect(harness.sessionMappings.get(sessionId)?.agySessionId).toBe("agy-sess-1");
  expect(harness.sessionMappings.get(sessionId)?.lastSyncedUuid).toEqual(expect.any(String));
});

test("a backgrounded command without a toolSummary keeps the card's own label", async () => {
  const { harness } = await runTranscriptWakeupScenario(() => createBackgroundingAgy(false));
  const rowId = taskRowId(harness.emitted, "agy-sess-1/task-1235");
  const started = taskEventsOf(harness.emitted, rowId).filter((line) => line.subtype === "task_started");
  expect(started).toEqual([
    expect.objectContaining(
      wireObject([
        ["subtype", "task_started"],
        ["description", "Push dev"],
      ]),
    ),
  ]);
});

interface MergingWorld {
  readonly harness: SessionHarness;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
  readonly works: ReturnType<typeof agyAtWork>;
}

/** `agy`, on its own once its turn ended, runs a command it words as `toolSummary`. */
async function startMerging(toolSummary: string): Promise<MergingWorld> {
  const wakeup = createFakeWakeupPort();
  const agy = createBackgroundingAgy();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Push and merge" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result") && !wakeup.isPaused());
  const works = agyAtWork({ agy, wakeup }, "session");
  await works({
    kind: "planner",
    stepIndex: CALL_STEP,
    thinking: "",
    content: "Merging now.",
    toolCalls: [
      {
        name: "run_command",
        input: wireObject([
          ["CommandLine", "gh pr merge 75 --merge"],
          ["toolSummary", toolSummary],
        ]),
      },
    ],
    usage: undefined,
  });
  return { harness, stdin, running, works };
}

/** The result `agy` writes at `stepIndex` for a call it sent to the background. */
function backgroundedAt(stepIndex: number, words: string | undefined): WakeupTranscriptStep {
  const taskId = `agy-sess-1/task-${stepIndex}`;
  return {
    kind: "tool_result",
    stepIndex,
    status: "RUNNING",
    content: `Tool is running as a background task with task id: ${taskId}`,
    backgroundTaskId: taskId,
    backgroundDescription: words,
  };
}

test("a command agy sends to the background on its own is named as its card is, or Background command with no card", async () => {
  const { harness, stdin, running, works } = await startMerging("Merging PR 75");
  await works(
    backgroundedAt(CALL_STEP + 1, "gh pr merge 75 --merge"),
    backgroundedAt(CALL_STEP + 2, undefined),
  );
  stdin.end();
  await running;
  const byTask = (taskId: string): readonly JsonRecord[] =>
    taskEventsOf(harness.emitted, taskRowId(harness.emitted, taskId));
  expect(byTask("agy-sess-1/task-1236")).toEqual([
    expect.objectContaining(
      wireObject([
        ["subtype", "task_started"],
        ["description", "Merging PR 75"],
      ]),
    ),
  ]);
  expect(byTask("agy-sess-1/task-1237")).toEqual([
    expect.objectContaining(
      wireObject([
        ["subtype", "task_started"],
        ["description", "Background command"],
      ]),
    ),
  ]);
});

/** `agy` sends its command to the background in `words`, and Desktop stops it. */
async function stopInBackground(toolSummary: string, words: string): Promise<SessionHarness> {
  const { harness, stdin, running, works } = await startMerging(toolSummary);
  await works(backgroundedAt(CALL_STEP + 1, words));
  await waitUntil(() => harness.emitted.some((line) => line.subtype === "task_started"));
  stdin.push(
    controlLine(
      "stop-1",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", taskRowId(harness.emitted, "agy-sess-1/task-1236")],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-1") !== undefined);
  stdin.end();
  await running;
  return harness;
}

test("a backgrounding whose raw text is a schedule is asked to ask Gemini, never stopped", async () => {
  const harness = await stopInBackground("Unrelated words", "Timer: check the staging build");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("Ask Gemini to stop schedule") },
  });
});

test("a schedule-worded card summary never reclassifies a witnessed local_bash task", async () => {
  const harness = await stopInBackground("Timer: nightly sweep", "gh pr merge 75 --merge");
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: {
      subtype: "error",
      error: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
    },
  });
});
