import type { JsonRecord, JsonValue, SubagentStepEvent } from "./acp.types.ts";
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
import { assistantMessageOf } from "./acp-message-events.policy.ts";

/*
 * Pure parser for `agy` subagent transcripts
 * (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`): extracts subagent conversation
 * ids from tool updates and turns `PLANNER_RESPONSE` lines into live Desktop `task_progress` summaries and
 * `parent_tool_use_id`-scoped tool cards.
 */

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const TIMESTAMP_HEADER_PATTERN = /^(?:Created At:[^\r\n]*\r?\n\s*)?(?:Completed At:[^\r\n]*\r?\n\s*)?/u;
const NUMERIC_PATTERN = /^-?\d+(?:\.\d+)?$/u;

/** Extracts a subagent UUID from tool result text such as `Created the following subagent: { "conversationId": "..." }`. */
function subagentConversationIdFromText(text: string): string | undefined {
  const reply = text.trim().replace(TIMESTAMP_HEADER_PATTERN, "").trim();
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
    return JSON.parse(trimmed);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return value;
    }
    throw error;
  }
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
  return normalizeTranscriptArgs(args ?? {});
}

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
    const message = assistantMessageOf({
      id: `msg_${context.uuid()}`,
      model: options.model,
      content: blocks,
      stopReason: "tool_use",
    });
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
  normalizeTranscriptArgs,
  rawInputFromToolCall,
  subagentConversationIdFromText,
  subagentStepFramesOf,
};
