import { expect, test } from "bun:test";
import { usageOfSessionUpdate } from "./acp-control.policy.ts";
import { wireObject } from "./acp-json.policy.ts";
import { normalizeTranscriptArgs } from "./acp-subagent-transcript.policy.ts";
import {
  backgroundTaskFromText,
  chatQuestionReadOf,
  parseWakeupStepsFromChunk,
} from "./acp-wakeup.policy.ts";

/*
 * Behavior tests for pure reactive wakeup parsing (`agy` `transcript.jsonl`), JSON-encoded transcript arg
 * normalization, and ACP `usage_update` parsing.
 */

const SAMPLE_INPUT_TOKENS = 5151;
const SAMPLE_CACHE_READ = 32_288;
const SAMPLE_OUTPUT_TOKENS = 858;
const USAGE_USED = 45_000;
const USAGE_WINDOW = 500_000;
const TIMEOUT_MS = 10_000;

function sampleWakeupChunk(): string {
  return [
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content: "<SYSTEM_MESSAGE>\nReminder: work efficiently.\n</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-22T15:21:22Z sender=sess/task-1235 priority=MESSAGE_PRIORITY_HIGH content=Task id "sess/task-1235" finished with result:\nCommand exited with code 0.\n</SYSTEM_MESSAGE>',
    }),
    JSON.stringify(
      wireObject([
        ["type", "PLANNER_RESPONSE"],
        ["thinking", "All checks passed."],
        ["input_tokens", SAMPLE_INPUT_TOKENS],
        ["cache_read_tokens", SAMPLE_CACHE_READ],
        ["output_tokens", SAMPLE_OUTPUT_TOKENS],
        [
          "tool_calls",
          [
            {
              name: "run_command",
              args: wireObject([
                ["CommandLine", '"gh pr create --base main"'],
                ["TimeoutMs", String(TIMEOUT_MS)],
              ]),
            },
          ],
        ],
      ]),
    ),
    JSON.stringify({
      type: "GENERIC",
      source: "MODEL",
      status: "RUNNING",
      content:
        "Tool is running as a background task with task id: sess/task-1241\nTask Description: gh pr checks 75",
    }),
    JSON.stringify({ type: "PLANNER_RESPONSE", content: "Opened PR #75." }),
    JSON.stringify({ type: "USER_INPUT", content: "thanks" }),
  ].join("\n");
}

test("parses reactive [Message] wakeups, PLANNER_RESPONSE steps, and GENERIC results while ignoring reminders", () => {
  const steps = parseWakeupStepsFromChunk(sampleWakeupChunk());
  expect(steps).toEqual([
    {
      kind: "wakeup_message",
      sender: "sess/task-1235",
      taskId: "sess/task-1235",
      status: "completed",
      summary: 'Task id "sess/task-1235" finished with result: Command exited with code 0. </SYSTEM_MESSAGE>',
    },
    {
      kind: "planner",
      thinking: "All checks passed.",
      content: "",
      toolCalls: [
        {
          name: "run_command",
          input: wireObject([
            ["CommandLine", "gh pr create --base main"],
            ["TimeoutMs", TIMEOUT_MS],
          ]),
        },
      ],
      usage: {
        inputTokens: SAMPLE_INPUT_TOKENS,
        outputTokens: SAMPLE_OUTPUT_TOKENS,
        cacheCreationInputTokens: 0,
        cacheReadInputTokens: SAMPLE_CACHE_READ,
      },
    },
    {
      kind: "tool_result",
      status: "RUNNING",
      content:
        "Tool is running as a background task with task id: sess/task-1241\nTask Description: gh pr checks 75",
      backgroundTaskId: "sess/task-1241",
      backgroundDescription: "gh pr checks 75",
    },
    { kind: "planner", thinking: "", content: "Opened PR #75.", toolCalls: [], usage: undefined },
    { kind: "user_input", content: "thanks", isTruncated: false },
  ]);
});

test("a read agy cut short is marked so, since part of a message is not the message", () => {
  const content = "<USER_REQUEST>\nA long brief that agy cut…";
  const line = JSON.stringify(
    wireObject([
      ["type", "USER_INPUT"],
      ["step_index", CUT_READ_STEP],
      ["content", content],
      ["truncated_fields", ["content"]],
    ]),
  );

  expect(parseWakeupStepsFromChunk(line)).toEqual([
    { kind: "user_input", stepIndex: CUT_READ_STEP, content, isTruncated: true },
  ]);

  const cutGeneric = JSON.stringify(
    wireObject([
      ["type", "GENERIC"],
      ["source", "MODEL"],
      ["status", "DONE"],
      ["content", "User responded to your questions:\nQ1: Approach?\nA1: Short"],
      ["truncated_fields", ["content"]],
    ]),
  );
  const [genericStep] = parseWakeupStepsFromChunk(cutGeneric);
  expect(genericStep).toMatchObject({ kind: "tool_result", isTruncated: true });
  if (genericStep?.kind !== "tool_result") {
    throw new Error("Expected tool_result step");
  }
  expect(chatQuestionReadOf(genericStep)).toBeUndefined();
});

test("flags non-zero task exit codes as failed and decodes JSON-encoded transcript args cleanly", () => {
  const failedLine = JSON.stringify({
    type: "SYSTEM_MESSAGE",
    content:
      '[Message] sender=sess/task-9 content=Task id "sess/task-9" finished with result:\nCommand exited with code 1.',
  });
  const [step] = parseWakeupStepsFromChunk(failedLine);
  expect(step).toMatchObject({ kind: "wakeup_message", taskId: "sess/task-9", status: "failed" });
  const subagentFailureChunk = [
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content: "[Message] sender=sub-1 status=FAILED content=Timed out waiting for tool",
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content: "[Message] sender=sub-2 content=Subagent research-1 failed: context limit exceeded",
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content: "[Message] sender=sub-3 content=Audit passed with 0 errors found",
    }),
  ].join("\n");
  expect(parseWakeupStepsFromChunk(subagentFailureChunk)).toMatchObject([
    { kind: "wakeup_message", sender: "sub-1", status: "failed" },
    { kind: "wakeup_message", sender: "sub-2", status: "failed" },
    { kind: "wakeup_message", sender: "sub-3", status: "completed" },
  ]);
  expect(
    backgroundTaskFromText(
      "Tool is running as a background task with task id: abc/task-42\nTask Description: push dev\n",
    ),
  ).toEqual({ taskId: "abc/task-42", description: "push dev\n" });
  expect(
    normalizeTranscriptArgs(
      wireObject([
        ["Path", '"/repo/a.ts"'],
        ["Overwrite", "true"],
        ["Plain", "already plain"],
      ]),
    ),
  ).toEqual(
    wireObject([
      ["Path", "/repo/a.ts"],
      ["Overwrite", true],
      ["Plain", "already plain"],
    ]),
  );
  expect(
    usageOfSessionUpdate({ sessionUpdate: "usage_update", used: USAGE_USED, size: USAGE_WINDOW }),
  ).toEqual({
    usage: {
      inputTokens: USAGE_USED,
      outputTokens: 0,
      cacheCreationInputTokens: 0,
      cacheReadInputTokens: 0,
    },
    contextWindow: USAGE_WINDOW,
  });
});

test("a window capacity or incomplete step breakdown alone gives no context measurement", () => {
  const sample = { sessionUpdate: "usage_update", size: USAGE_WINDOW, inputTokens: SAMPLE_INPUT_TOKENS };
  expect(usageOfSessionUpdate(sample)).toEqual({ usage: undefined, contextWindow: USAGE_WINDOW });
  expect(usageOfSessionUpdate({ ...sample, outputTokens: SAMPLE_OUTPUT_TOKENS }).usage).toMatchObject({
    inputTokens: SAMPLE_INPUT_TOKENS,
    outputTokens: SAMPLE_OUTPUT_TOKENS,
  });
});

const STEP_INDEX_BG = 4276;
const STEP_INDEX_FINAL = 4277;
const CUT_READ_STEP = 12;

test("preserves monotonic step_index when present on agy transcript steps", () => {
  const chunk = [
    JSON.stringify(
      wireObject([
        ["step_index", STEP_INDEX_BG],
        ["type", "GENERIC"],
        ["source", "MODEL"],
        ["status", "RUNNING"],
        ["content", "Tool is running as a background task with task id: s/task-4276\nTask Description: test"],
      ]),
    ),
    JSON.stringify(
      wireObject([
        ["step_index", STEP_INDEX_FINAL],
        ["type", "PLANNER_RESPONSE"],
        ["content", "Tests running."],
      ]),
    ),
  ].join("\n");
  expect(parseWakeupStepsFromChunk(chunk)).toMatchObject([
    { kind: "tool_result", stepIndex: STEP_INDEX_BG, status: "RUNNING", backgroundTaskId: "s/task-4276" },
    { kind: "planner", stepIndex: STEP_INDEX_FINAL, content: "Tests running." },
  ]);
});

test("classifies still-running/cron nudges as running and terminal Task id / one-shot timer messages by outcome", () => {
  const chunk = [
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        "[Message] timestamp=2026-11-29T01:15:36Z sender=sess/task-9558 priority=MESSAGE_PRIORITY_HIGH content=Background command is still running after 600s: gh pr checks 882 --watch --interval 15",
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T11:35:22Z sender=sess/task-4436 priority=MESSAGE_PRIORITY_HIGH content=Overnight health check (iteration 1)\n</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        "<SYSTEM_MESSAGE>\n[Message] timestamp=2026-11-24T11:33:06Z sender=sess/task-73 priority=MESSAGE_PRIORITY_HIGH content=Timer expired waiting for task-53.\n</SYSTEM_MESSAGE>",
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        '[Message] timestamp=2026-11-29T01:17:02Z sender=sess/task-9558 priority=MESSAGE_PRIORITY_LOW content=Task id "sess/task-9558" was canceled with result:\nTool execution was canceled',
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        '[Message] timestamp=2026-11-29T01:17:05Z sender=sess/task-9559 priority=MESSAGE_PRIORITY_HIGH content=Task id "sess/task-9559" failed with result:\nBoom',
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        '[Message] timestamp=2026-11-29T01:17:09Z sender=sess/task-9560 priority=MESSAGE_PRIORITY_HIGH content=Task id "sess/task-9560" finished.',
    }),
    JSON.stringify({
      type: "SYSTEM_MESSAGE",
      content:
        '[Message] timestamp=2026-11-29T01:17:10Z sender=sess/task-9561 priority=MESSAGE_PRIORITY_LOW content=Task id "sess/task-9561" was canceled.',
    }),
  ].join("\n");
  expect(parseWakeupStepsFromChunk(chunk)).toMatchObject([
    { kind: "wakeup_message", sender: "sess/task-9558", taskId: undefined, status: "running" },
    { kind: "wakeup_message", sender: "sess/task-4436", taskId: undefined, status: "running" },
    { kind: "wakeup_message", sender: "sess/task-73", taskId: undefined, status: "completed" },
    { kind: "wakeup_message", sender: "sess/task-9558", taskId: "sess/task-9558", status: "stopped" },
    { kind: "wakeup_message", sender: "sess/task-9559", taskId: "sess/task-9559", status: "failed" },
    { kind: "wakeup_message", sender: "sess/task-9560", taskId: "sess/task-9560", status: "completed" },
    { kind: "wakeup_message", sender: "sess/task-9561", taskId: "sess/task-9561", status: "stopped" },
  ]);
});

test("ignores Task id banners and non-zero exit codes quoted inside subagent prose", () => {
  const line = JSON.stringify({
    type: "SYSTEM_MESSAGE",
    content:
      '[Message] timestamp=2026-11-29T02:08:28Z sender=subagent-reviewer-1 priority=MESSAGE_PRIORITY_HIGH content=Review report: quoting `Task id "sess/task-9" was canceled.` and `Command exited with code 1` in prose.',
  });
  expect(parseWakeupStepsFromChunk(line)).toMatchObject([
    {
      kind: "wakeup_message",
      sender: "subagent-reviewer-1",
      taskId: undefined,
      status: "completed",
    },
  ]);
});
