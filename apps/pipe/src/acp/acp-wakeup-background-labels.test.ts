import { expect, test } from "bun:test";
import {
  createBackgroundingAgy,
  createFakeWakeupPort,
  runTranscriptWakeupScenario,
  taskEventsOf,
} from "./_acp-backgrounding-scene.ts";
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
import type { JsonRecord } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

test("Path A: streams agy transcript reactive wakeup turns into Desktop and tracks backgrounded commands", async () => {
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

/** A between-turn transcript whose fused planner projects one `run_command` card, then reports its task RUNNING. */
async function transcriptPairingWorld(): Promise<SessionHarness> {
  const wakeup = createFakeWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createBackgroundingAgy(),
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Push and merge" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result") && !wakeup.isPaused());
  wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Merging now.",
    toolCalls: [
      {
        name: "run_command",
        input: wireObject([
          ["CommandLine", "gh pr merge 75 --merge"],
          ["toolSummary", "Merging PR 75"],
        ]),
      },
    ],
    usage: undefined,
  });
  wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: "",
    backgroundTaskId: "agy-sess-1/task-1236",
    backgroundDescription: "gh pr merge 75 --merge",
  });
  wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: "",
    backgroundTaskId: "agy-sess-1/task-1237",
    backgroundDescription: undefined,
  });
  stdin.end();
  await running;
  return harness;
}

test("a transcript-backgrounded command inherits its paired card, or falls back to Background command", async () => {
  const harness = await transcriptPairingWorld();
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

/** A between-turn transcript whose planner projects a schedule-worded card, before a RUNNING report. */
async function schedulePairingWorld(options: {
  readonly toolSummary: string;
  readonly backgroundDescription: string;
}): Promise<SessionHarness> {
  const wakeup = createFakeWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createBackgroundingAgy(),
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Push and merge" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result") && !wakeup.isPaused());
  wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Merging now.",
    toolCalls: [
      {
        name: "run_command",
        input: wireObject([
          ["CommandLine", "gh pr merge 75 --merge"],
          ["toolSummary", options.toolSummary],
        ]),
      },
    ],
    usage: undefined,
  });
  wakeup.emit({
    kind: "tool_result",
    status: "RUNNING",
    content: "",
    backgroundTaskId: "agy-sess-1/task-1236",
    backgroundDescription: options.backgroundDescription,
  });
  await waitUntil(() => harness.emitted.some((line) => line.subtype === "task_started"));
  const rowId = taskRowId(harness.emitted, "agy-sess-1/task-1236");
  stdin.push(
    controlLine(
      "stop-1",
      wireObject([
        ["subtype", "stop_task"],
        ["task_id", rowId],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "stop-1") !== undefined);
  stdin.end();
  await running;
  return harness;
}

test("a backgrounding whose raw text is a schedule is asked to ask Gemini, never stopped", async () => {
  const harness = await schedulePairingWorld({
    toolSummary: "Unrelated words",
    backgroundDescription: "Timer: check the staging build",
  });
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("Ask Gemini to stop schedule") },
  });
});

test("a schedule-worded card summary never reclassifies a witnessed local_bash task", async () => {
  const harness = await schedulePairingWorld({
    toolSummary: "Timer: nightly sweep",
    backgroundDescription: "gh pr merge 75 --merge",
  });
  expect(findControlReply(harness.emitted, "stop-1")).toMatchObject({
    response: {
      subtype: "error",
      error: "stop_task: seatd-pipe could not identify this command's launch, so nothing was stopped",
    },
  });
});
