import type { JsonRecord, JsonValue, SubagentStepEvent, ToolCard } from "./acp.types.ts";
import { taskProgressFrame } from "./acp-control-frames.policy.ts";
import { assistantFrame, type FrameContext } from "./acp-frames.policy.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";

/*
 * Pure parser for `agy` subagent transcripts (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`):
 * extracts subagent conversation ids from ACP tool updates, matches newly spawned transcripts to their parent
 * `invoke_subagent` prompt, and turns `PLANNER_RESPONSE` lines into live Desktop `task_progress` summaries and
 * `parent_tool_use_id`-scoped tool cards.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TIMESTAMP_HEADER_PATTERN = /^(?:Created At:[^\r\n]*\r?\n\s*)?(?:Completed At:[^\r\n]*\r?\n\s*)?/u;
const NUMERIC_PATTERN = /^-?\d+(?:\.\d+)?$/u;
const SUMMARY_LIMIT = 120;
const PROMPT_MATCH_PREFIX_LEN = 80;

function clipSummary(text: string): string {
  const singleLine = text.replace(/\s+/gu, " ").trim();
  if (singleLine.length <= SUMMARY_LIMIT) {
    return singleLine;
  }
  return `${singleLine.slice(0, SUMMARY_LIMIT - 1)}…`;
}

/** Extracts a subagent UUID from tool result text such as `Created the following subagent: { "conversationId": "..." }`. */
function subagentConversationIdFromText(text: string): string | undefined {
  const reply = text.trim().replace(TIMESTAMP_HEADER_PATTERN, "").trim();
  const label = "Launched conversationId: ";
  if (reply.startsWith(label)) {
    const id = reply.slice(label.length);
    if (UUID_PATTERN.test(id)) {
      return id;
    }
  }
  const created = "Created the following subagent:";
  if (reply.startsWith(created)) {
    const trailer =
      "The subagent will send you a message when it has completed its task or requires guidance. There is no need to poll for its response.";
    let body = reply.slice(created.length).trim();
    if (body.endsWith(trailer)) {
      body = body.slice(0, -trailer.length).trim();
    }
    return spawnIdOf(parseJsonRecordLine(body));
  }
  return undefined;
}

function spawnIdOf(record: JsonRecord | undefined): string | undefined {
  const id = stringField(record, "conversationId") ?? stringField(record, "conversation_id");
  if (id !== undefined && UUID_PATTERN.test(id)) {
    return id;
  }
  return undefined;
}

/** Only the spawn's own ID field or its complete acknowledgement, not arbitrary output mentioning a UUID. */
function conversationIdFromUpdate(update: JsonRecord): string | undefined {
  const { rawOutput } = update;
  if (isJsonRecord(rawOutput)) {
    return spawnIdOf(rawOutput);
  }
  if (typeof rawOutput === "string") {
    const id = subagentConversationIdFromText(rawOutput) ?? spawnIdOf(parseJsonRecordLine(rawOutput));
    if (id !== undefined) {
      return id;
    }
  }
  const entries = arrayField(update, "content");
  if (entries.length === 1 && isJsonRecord(entries[0])) {
    return subagentConversationIdFromText(stringField(recordField(entries[0], "content"), "text") ?? "");
  }
  return undefined;
}

/** Whether the beginning of an `agy` transcript belongs to the given `invoke_subagent` prompt. */
function isTranscriptForPrompt(jsonlHead: string, prompt: string, parentSessionId?: string): boolean {
  const needle = prompt.trim().slice(0, PROMPT_MATCH_PREFIX_LEN);
  if (needle.length === 0) {
    return false;
  }
  const hasParentFilter = parentSessionId !== undefined && parentSessionId.length > 0;
  for (const rawLine of jsonlHead.split("\n")) {
    const record = parseJsonRecordLine(rawLine);
    const kind = stringField(record, "type");
    if (kind === "USER_INPUT" || kind === "SYSTEM_MESSAGE") {
      const content = stringField(record, "content") ?? "";
      const hasSenderMismatch =
        kind === "SYSTEM_MESSAGE" &&
        hasParentFilter &&
        content.includes("sender=") &&
        !content.includes(`sender=${parentSessionId}`);
      if (!hasSenderMismatch && content.includes(needle)) {
        return true;
      }
    }
  }
  return false;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (Array.isArray(value)) {
    return value.every(isJsonValue);
  }
  return isJsonRecord(value);
}

function decodeTranscriptArgValue(value: JsonValue | undefined): JsonValue | undefined {
  if (typeof value !== "string") {
    return value;
  }
  const trimmed = value.trim();
  const looksEncoded =
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]")) ||
    trimmed === "true" ||
    trimmed === "false" ||
    trimmed === "null" ||
    NUMERIC_PATTERN.test(trimmed);
  if (!looksEncoded) {
    return value;
  }
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (isJsonValue(parsed)) {
      return parsed;
    }
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return value;
    }
    throw error;
  }
  return value;
}

/** Decodes JSON-encoded string values inside an `agy` `transcript.jsonl` `tool_calls[].args` object. */
function normalizeTranscriptArgs(args: JsonRecord): JsonRecord {
  const entries: [string, JsonValue | undefined][] = [];
  for (const [key, value] of Object.entries(args)) {
    entries.push([key, decodeTranscriptArgValue(value)]);
  }
  return wireObject(entries);
}

function rawInputFromToolCall(toolCall: JsonRecord): JsonRecord {
  const args =
    recordField(toolCall, "arguments") ?? recordField(toolCall, "args") ?? recordField(toolCall, "input");
  if (args !== undefined) {
    return normalizeTranscriptArgs(args);
  }
  const argsJson = stringField(toolCall, "arguments_json") ?? stringField(toolCall, "arguments");
  if (argsJson !== undefined) {
    const parsed = parseJsonRecordLine(argsJson);
    if (parsed !== undefined) {
      return normalizeTranscriptArgs(parsed);
    }
  }
  return {};
}

function summaryForCard(card: ToolCard): string {
  const command = stringField(card.input, "command");
  if (card.name === "Bash" && command !== undefined) {
    return clipSummary(`Running ${command}`);
  }
  const filePath = stringField(card.input, "file_path");
  if (filePath !== undefined && filePath.length > 0) {
    const base = filePath.split("/").findLast((part) => part.length > 0) ?? filePath;
    return clipSummary(`${card.name} ${base}`);
  }
  const pattern = stringField(card.input, "pattern") ?? stringField(card.input, "query");
  if (pattern !== undefined && pattern.length > 0) {
    return clipSummary(`${card.name} ${pattern}`);
  }
  if (card.title.length > 0) {
    return clipSummary(card.title);
  }
  return clipSummary(card.name);
}

function stepFromPlannerRecord(
  record: JsonRecord,
  mcpServerNames: readonly string[],
): SubagentStepEvent | undefined {
  const calls = arrayField(record, "tool_calls").filter(isJsonRecord);
  if (calls.length > 0) {
    const toolCards: ToolCard[] = [];
    for (const call of calls) {
      const name = stringField(call, "name");
      if (name !== undefined && name.length > 0) {
        const rawInput = rawInputFromToolCall(call);
        toolCards.push(toolCardOf({ name, title: name, rawInput }, mcpServerNames));
      }
    }
    if (toolCards.length > 0) {
      const summaries = toolCards.map((card) => summaryForCard(card));
      return { summary: clipSummary(summaries.join(" · ")), toolCards };
    }
  }
  const thinking = stringField(record, "thinking")?.trim();
  if (thinking !== undefined && thinking.length > 0) {
    return { summary: clipSummary(thinking), toolCards: [] };
  }
  return undefined;
}

/**
 * Parses newly appended `agy` `transcript.jsonl` lines into live Desktop progress steps; `mcpServerNames` are the
 * session's MCP servers, so a direct `mcp_<server>_<tool>` call is drawn as the live session draws it.
 */
function subagentStepsFromChunk(
  jsonlChunk: string,
  mcpServerNames: readonly string[],
): readonly SubagentStepEvent[] {
  const steps: SubagentStepEvent[] = [];
  for (const rawLine of jsonlChunk.split("\n")) {
    const record = parseJsonRecordLine(rawLine);
    if (record !== undefined && stringField(record, "type") === "PLANNER_RESPONSE") {
      const step = stepFromPlannerRecord(record, mcpServerNames);
      if (step !== undefined) {
        steps.push(step);
      }
    }
  }
  return steps;
}

const ZERO_USAGE: JsonRecord = wireObject([
  ["input_tokens", 0],
  ["output_tokens", 0],
]);

/** Builds Desktop `task_progress` and `parent_tool_use_id`-scoped `assistant` tool frames for one subagent step. */
function subagentStepFramesOf(
  context: FrameContext,
  options: {
    readonly taskId: string;
    readonly toolUseId: string;
    readonly description: string;
    readonly isBackgrounded: boolean;
    readonly model: string;
    readonly step: SubagentStepEvent;
  },
): readonly JsonRecord[] {
  const frames: JsonRecord[] = [
    taskProgressFrame(context, {
      taskId: options.taskId,
      toolUseId: options.toolUseId,
      taskType: "local_agent",
      description: options.description,
      isBackgrounded: options.isBackgrounded,
      summary: options.step.summary,
    }),
  ];
  if (options.step.toolCards.length > 0) {
    const blocks = options.step.toolCards.map((card) => ({
      type: "tool_use",
      id: `sub_${context.uuid()}`,
      name: card.name,
      input: card.input,
    }));
    const message = wireObject([
      ["id", `msg_${context.uuid()}`],
      ["type", "message"],
      ["role", "assistant"],
      ["model", options.model],
      ["content", blocks],
      ["stop_reason", "tool_use"],
      ["stop_sequence", null],
      ["usage", ZERO_USAGE],
    ]);
    frames.push(
      assistantFrame(context.sessionId, message, {
        uuid: context.uuid(),
        parentToolUseId: options.toolUseId,
      }),
    );
  }
  return frames;
}

export {
  conversationIdFromUpdate,
  isTranscriptForPrompt,
  normalizeTranscriptArgs,
  subagentConversationIdFromText,
  subagentStepFramesOf,
  subagentStepsFromChunk,
};
