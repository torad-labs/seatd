import type { JsonRecord, TurnUsage, WakeupToolCall, WakeupTranscriptStep } from "./acp.types.ts";
import { arrayField, isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";
import { normalizeTranscriptArgs, subagentConversationIdFromText } from "./acp-subagent-transcript.policy.ts";
import { fullStepContentOf } from "./acp-transcript-full.policy.ts";
import { parseSystemMessage } from "./acp-wakeup-message.policy.ts";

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

function parseJsonLine(rawLine: string): JsonRecord | undefined {
  const trimmed = rawLine.trim();
  if (trimmed.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isJsonRecord(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return undefined;
    }
    throw error;
  }
  return undefined;
}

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
      const rawArgs =
        recordField(entry, "args") ?? recordField(entry, "arguments") ?? recordField(entry, "input");
      let input: JsonRecord = {};
      if (rawArgs !== undefined) {
        input = normalizeTranscriptArgs(rawArgs);
      }
      calls.push({ name, input });
    }
  }
  return calls;
}

function parseGenericResult(record: JsonRecord): WakeupTranscriptStep | undefined {
  if (stringField(record, "source") !== "MODEL") {
    return undefined;
  }
  const rawStatus = stringField(record, "status")?.toUpperCase() ?? "DONE";
  let status: "DONE" | "RUNNING" | "ERROR" | "CANCELLED" = "DONE";
  if (rawStatus === "RUNNING") {
    status = "RUNNING";
  } else if (rawStatus === "ERROR" || rawStatus === "FAILED") {
    status = "ERROR";
  } else if (rawStatus === "CANCELLED" || rawStatus === "CANCELED") {
    status = "CANCELLED";
  }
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
    content,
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
  const isCancelled = status === "CANCELED" || status === "CANCELLED";
  const isDiscarded = isBlank || status === "ERROR";
  const step = { kind: "planner", thinking, content, toolCalls, usage } as const;
  return { ...step, ...(isDiscarded && { isDiscarded }), ...(isCancelled && { isCancelled }) };
}

function timeOf(isoTime: string | undefined): number | undefined {
  const parsed = Date.parse(isoTime ?? "");
  if (Number.isNaN(parsed)) {
    return undefined;
  }
  return parsed;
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
    createdAtMs: timeOf(stringField(record, "created_at")),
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
    const record = parseJsonLine(rawLine);
    if (record !== undefined) {
      const step = parseRecord(record);
      if (step !== undefined) {
        steps.push(step);
      }
    }
  }
  return steps;
}

/** The whole summary of the compaction at `stepIndex`, read from the end of `agy`'s `transcript_full.jsonl`. */
function fullCheckpointSummaryOf(jsonlTail: string, stepIndex: number): string | undefined {
  return fullStepContentOf(jsonlTail, { kind: "CHECKPOINT", stepIndex });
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

/** Projects a transcript `PLANNER_RESPONSE` step into synthetic ACP `session/update` frames. */
function plannerUpdatesOf(
  step: Extract<WakeupTranscriptStep, { readonly kind: "planner" }>,
  nextToolCallId: () => string,
): { readonly updates: readonly JsonRecord[]; readonly toolCallIds: readonly string[] } {
  const updates: JsonRecord[] = [];
  const toolCallIds: string[] = [];
  if (step.thinking.length > 0) {
    updates.push({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: step.thinking } });
  }
  if (step.content.length > 0) {
    updates.push({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: step.content } });
  }
  for (const call of step.toolCalls) {
    const toolCallId = nextToolCallId();
    toolCallIds.push(toolCallId);
    updates.push({
      sessionUpdate: "tool_call",
      toolCallId,
      name: call.name,
      title: call.name,
      kind: "other",
      rawInput: call.input,
    });
  }
  return { updates, toolCallIds };
}

/** Projects a transcript `GENERIC` tool result into a synthetic ACP `tool_call_update` frame. */
function toolResultUpdateOf(
  toolCallId: string,
  step: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>,
): JsonRecord {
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
  step: Extract<WakeupTranscriptStep, { readonly kind: "tool_result" }>,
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
  fullCheckpointSummaryOf,
  isChatQuestionStep,
  parseWakeupStepsFromChunk,
  plannerUpdatesOf,
  toolResultUpdateOf,
};
