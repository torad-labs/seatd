import type {
  JsonRecord,
  ToolResultStep,
  TurnUsage,
  WakeupToolCall,
  WakeupTranscriptStep,
} from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  stringField,
} from "./acp-json.policy.ts";
import { resultTextOf } from "./acp-result-text.policy.ts";
import { rawInputFromToolCall, subagentConversationIdFromText } from "./acp-subagent-transcript.policy.ts";
import { parseSystemMessage } from "./acp-wakeup-message.policy.ts";
import { parseIsoTimestampMs } from "./agy-mirror-metadata.policy.ts";

/*
 * Pure parser for `agy` session transcripts (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`)
 * between Desktop user turns: detects reactive `[Message]` wakeups (background commands, subagents, timers, peer messages),
 * parses `PLANNER_RESPONSE` thinking/text/tool_calls/usage, correlates `GENERIC` tool results and backgrounded tasks,
 * and reads the `CHECKPOINT` summary `agy` writes each time it compacts its own context.
 */

const BACKGROUND_TASK_ID_PATTERN = /Tool is running as a background task with task id:\s*(?<taskId>[^\s]+)/u;
/** The label before the command, on a line of its own after the task's id; the command keeps its own leading blanks. */
const TASK_DESCRIPTION = /(?:^|\n)[ \t]*Task Description:[ \t]?/u;
const TASK_LOGS_PREFIX = "Task logs are available at:";

function usageFromPlannerRecord(record: JsonRecord): TurnUsage | undefined {
  const inputTokens = numberField(record, "input_tokens") ?? 0;
  const outputTokens = numberField(record, "output_tokens") ?? 0;
  const cacheReadInputTokens = numberField(record, "cache_read_tokens") ?? 0;
  const cacheCreationInputTokens = numberField(record, "cache_creation_tokens") ?? 0;
  if (inputTokens <= 0 && outputTokens <= 0 && cacheReadInputTokens <= 0 && cacheCreationInputTokens <= 0) {
    return undefined;
  }
  return { inputTokens, outputTokens, cacheCreationInputTokens, cacheReadInputTokens };
}

function toolCallsFromPlannerRecord(record: JsonRecord): readonly WakeupToolCall[] {
  const calls: WakeupToolCall[] = [];
  for (const entry of arrayField(record, "tool_calls").filter(isJsonRecord)) {
    const name = stringField(entry, "name");
    if (name !== undefined && name.length > 0) {
      calls.push({ name, input: rawInputFromToolCall(entry) });
    }
  }
  return calls;
}

/**
 * What a step's record says the step came to. `agy` marks a command's step `DONE` whatever the command's exit code
 * was, and records the code beside it (`exit_code`): one that is not 0 failed, as Claude Code's Bash call does. The
 * code is read from its own field, never from the step's text, which is the command's to write.
 */
function stepStatusOf(record: JsonRecord): "DONE" | "RUNNING" | "ERROR" | "CANCELLED" {
  const raw = stringField(record, "status")?.toUpperCase() ?? "DONE";
  if (raw === "RUNNING") {
    return "RUNNING";
  }
  if (raw === "CANCELLED" || raw === "CANCELED") {
    return "CANCELLED";
  }
  const exitCode = numberField(record, "exit_code") ?? 0;
  if (raw === "ERROR" || raw === "FAILED" || exitCode !== 0) {
    return "ERROR";
  }
  return "DONE";
}

function parseGenericResult(record: JsonRecord): WakeupTranscriptStep | undefined {
  if (stringField(record, "source") !== "MODEL") {
    return undefined;
  }
  const status = stepStatusOf(record);
  const content = stringField(record, "content") ?? "";
  const isTruncated = arrayField(record, "truncated_fields").includes("content");
  let task: ReturnType<typeof backgroundTaskFromText>;
  let subagentConversationId: string | undefined;
  if (status === "RUNNING") {
    task = backgroundTaskFromText(content);
  } else if (status === "DONE") {
    subagentConversationId = subagentConversationIdFromText(content);
  }
  return {
    kind: "tool_result",
    status,
    content: resultTextOf(content, status === "RUNNING"),
    ...(isTruncated && { isTruncated: true }),
    backgroundTaskId: task?.taskId,
    backgroundDescription: task?.description,
    ...(subagentConversationId !== undefined && { subagentConversationId }),
  };
}

/** A reply step. One `agy` marked failed, or left with no text, thought or call, is an attempt it threw away. */
function parsePlanner(record: JsonRecord): WakeupTranscriptStep {
  const thinking = stringField(record, "thinking") ?? "";
  const content = stringField(record, "content") ?? "";
  const toolCalls = toolCallsFromPlannerRecord(record);
  const usage = usageFromPlannerRecord(record);
  const isBlank = toolCalls.length === 0 && (content + thinking).trim().length === 0;
  const status = stringField(record, "status")?.toUpperCase();
  const isDiscarded = isBlank || status === "ERROR";
  const step = { kind: "planner", thinking, content, toolCalls, usage } as const;
  const isTruncated = arrayField(record, "truncated_fields").includes("content");
  return { ...step, ...(isDiscarded && { isDiscarded }), ...(isTruncated && { isTruncated }) };
}

function parseCheckpoint(record: JsonRecord): WakeupTranscriptStep | undefined {
  const summary = stringField(record, "content") ?? "";
  if (summary.trim().length === 0) {
    return undefined;
  }
  return {
    kind: "checkpoint",
    summary,
    isTruncated: arrayField(record, "truncated_fields").includes("content"),
    preTokens: (numberField(record, "input_tokens") ?? 0) + (numberField(record, "cache_read_tokens") ?? 0),
    createdAtMs: parseIsoTimestampMs(stringField(record, "created_at")),
  };
}

function withStepIndex(
  step: WakeupTranscriptStep | undefined,
  stepIndex: number | undefined,
): WakeupTranscriptStep | undefined {
  if (step === undefined || stepIndex === undefined) {
    return step;
  }
  return { ...step, stepIndex };
}

function parseRecord(record: JsonRecord): WakeupTranscriptStep | undefined {
  const stepIndex = numberField(record, "step_index");
  const kind = stringField(record, "type");
  if (kind === "USER_INPUT") {
    return withStepIndex(
      {
        kind: "user_input",
        content: stringField(record, "content"),
        isTruncated: arrayField(record, "truncated_fields").includes("content"),
      },
      stepIndex,
    );
  }
  if (kind === "SYSTEM_MESSAGE") {
    return withStepIndex(parseSystemMessage(record), stepIndex);
  }
  if (kind === "PLANNER_RESPONSE") {
    return withStepIndex(parsePlanner(record), stepIndex);
  }
  if (kind === "GENERIC") {
    return withStepIndex(parseGenericResult(record), stepIndex);
  }
  if (kind === "CHECKPOINT") {
    return withStepIndex(parseCheckpoint(record), stepIndex);
  }
  if (kind === "ERROR_MESSAGE") {
    return withStepIndex({ kind: "retry_note" }, stepIndex);
  }
  return undefined;
}

/** Parses newly appended lines from an `agy` session `transcript.jsonl` into reactive wakeup steps. */
function parseWakeupStepsFromChunk(jsonlChunk: string): readonly WakeupTranscriptStep[] {
  const steps: WakeupTranscriptStep[] = [];
  for (const rawLine of jsonlChunk.split("\n")) {
    const record = parseJsonRecordLine(rawLine);
    if (record !== undefined) {
      const step = parseRecord(record);
      if (step !== undefined) {
        steps.push(step);
      }
    }
  }
  return steps;
}

/** The command is literal argv text, including all lines before agy's task log footer. */
function backgroundDescriptionOf(text: string): string | undefined {
  const label = TASK_DESCRIPTION.exec(text);
  if (label === null) {
    return undefined;
  }
  const start = label.index + label[0].length;
  const logsAt = text.lastIndexOf(`\n${TASK_LOGS_PREFIX}`);
  if (logsAt < start) {
    return text.slice(start);
  }
  let end = logsAt;
  if (text[logsAt - 1] === "\r") {
    end -= 1;
  }
  return text.slice(start, end);
}

/** Extracts the id and description from an agy backgrounding result. */
function backgroundTaskFromText(
  text: string,
): { readonly taskId: string; readonly description: string | undefined } | undefined {
  const taskId = BACKGROUND_TASK_ID_PATTERN.exec(text)?.groups?.taskId;
  if (taskId === undefined) {
    return undefined;
  }
  return { taskId, description: backgroundDescriptionOf(text) };
}

const TOOL_RESULT_STATUS: ReadonlyMap<string, "completed" | "failed" | "cancelled"> = new Map([
  ["ERROR", "failed"],
  ["CANCELLED", "cancelled"],
]);

/** Projects a transcript `GENERIC` tool result into a synthetic `tool_call_update` frame. */
function toolResultUpdateOf(toolCallId: string, step: ToolResultStep): JsonRecord {
  return {
    sessionUpdate: "tool_call_update",
    toolCallId,
    status: TOOL_RESULT_STATUS.get(step.status) ?? "completed",
    rawOutput: step.content,
  };
}

const CHAT_ANSWER_PREFIX = "User responded to your questions:\n";
const CHAT_FIRST_ANSWER_MARKER = "\nA1: ";

function isChatQuestionStep(step: WakeupTranscriptStep): boolean {
  return step.kind === "tool_result" && step.status === "DONE" && step.content.startsWith(CHAT_ANSWER_PREFIX);
}

/**
 * When `agy`'s chat fallback (`askQuestionInChat`) consumes a user prompt as a `GENERIC` tool result instead of writing
 * a `USER_INPUT` step, reconstructs the `<USER_REQUEST>` envelope so `withRead` matches the exact prompt text.
 */
function chatQuestionReadOf(
  step: ToolResultStep,
): { readonly content: string; readonly isTruncated: false } | undefined {
  if (!isChatQuestionStep(step) || step.isTruncated === true) {
    return undefined;
  }
  const markerAt = step.content.indexOf(CHAT_FIRST_ANSWER_MARKER);
  if (markerAt < 0) {
    return undefined;
  }
  const answer = step.content.slice(markerAt + CHAT_FIRST_ANSWER_MARKER.length);
  return { content: `<USER_REQUEST>\n${answer}\n</USER_REQUEST>`, isTruncated: false };
}

export {
  backgroundTaskFromText,
  chatQuestionReadOf,
  isChatQuestionStep,
  parseWakeupStepsFromChunk,
  stepStatusOf,
  toolCallsFromPlannerRecord,
  toolResultUpdateOf,
  usageFromPlannerRecord,
};
