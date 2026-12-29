import type { JsonRecord, TurnUsage } from "./acp.types.ts";
import type { AgyTranscriptHead } from "./acp-context.types.ts";
import { isJsonRecord, numberField, parseJsonRecordLine, stringField } from "./acp-json.policy.ts";
import { usageFromPlannerRecord } from "./acp-wakeup.policy.ts";

/*
 * Claude-format JSONL transcript helpers for `seatd-pipe --agy`: formats user, assistant, tool_result, and
 * queue-operation lines, reads a Desktop message's text, and parses latest token counts from `agy`'s own
 * `transcript.jsonl`. The handoff a model is given when the conversation switches to it is `acp-handoff.policy.ts`,
 * and who a user line's row says wrote it is `acp-user-author.policy.ts`.
 */

interface TranscriptOwner {
  readonly sessionId: string;
  readonly cwd: string;
  readonly version: string;
  readonly entrypoint: string;
}

interface TranscriptLineInput {
  readonly owner: TranscriptOwner;
  readonly parentUuid: string | null;
  readonly uuid: string;
  readonly type: "user" | "assistant";
  readonly message: JsonRecord;
  readonly timestamp: string;
  readonly origin?: JsonRecord | undefined;
  readonly isMeta?: boolean | undefined;
  /** What made a wake-up, on the line of one, as Claude Code records it. */
  readonly wakeupSource?: string | undefined;
  /** How the person's message came, on the row of one that came through the SDK, as Claude Code records it. */
  readonly promptSource?: string | undefined;
  /** A page's data and content, under the names Claude Code gives them, so that Desktop draws it again on replay. */
  readonly mcpMeta?: JsonRecord | undefined;
  readonly toolUseResult?: readonly JsonRecord[] | undefined;
}

function transcriptLineOf(input: TranscriptLineInput): string {
  return JSON.stringify({
    parentUuid: input.parentUuid,
    isSidechain: false,
    userType: "external",
    cwd: input.owner.cwd,
    sessionId: input.owner.sessionId,
    version: input.owner.version,
    entrypoint: input.owner.entrypoint,
    type: input.type,
    message: input.message,
    mcpMeta: input.mcpMeta,
    toolUseResult: input.toolUseResult,
    ...(input.isMeta === true && { isMeta: true }),
    ...(input.wakeupSource !== undefined && { wakeupSource: input.wakeupSource }),
    ...(input.origin !== undefined && { origin: input.origin }),
    ...(input.promptSource !== undefined && { promptSource: input.promptSource }),
    uuid: input.uuid,
    timestamp: input.timestamp,
  });
}

function lastUuidOfTranscript(jsonl: string | undefined): string | null {
  if (jsonl === undefined || jsonl.length === 0) {
    return null;
  }
  const lines = jsonl.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const record = parseJsonRecordLine(lines[index] ?? "");
    const uuid = stringField(record, "uuid");
    if (uuid !== undefined && uuid.length > 0) {
      return uuid;
    }
  }
  return null;
}

interface QueueOperationInput {
  readonly sessionId: string;
  readonly operation: "enqueue" | "dequeue" | "remove";
  readonly timestamp: string;
  readonly commandUuid: string | undefined;
  readonly content: string | undefined;
  readonly reason: string | undefined;
  readonly origin?: JsonRecord | undefined;
}

/** The text of a Desktop user message, whether its `content` is a string or `[{ type: "text", text }]` blocks. */
function messageTextOf(message: JsonRecord | undefined): string | undefined {
  const content = message?.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  const texts: string[] = [];
  for (const block of content.filter(isJsonRecord)) {
    const text = stringField(block, "text");
    if (stringField(block, "type") === "text" && text !== undefined) {
      texts.push(text);
    }
  }
  if (texts.length === 0) {
    return undefined;
  }
  return texts.join("\n");
}

function queueOperationLineOf(input: QueueOperationInput): string {
  const { commandUuid, content, reason } = input;
  return JSON.stringify({
    type: "queue-operation",
    operation: input.operation,
    timestamp: input.timestamp,
    sessionId: input.sessionId,
    ...(commandUuid !== undefined && commandUuid !== "" && { commandUuid }),
    ...(content !== undefined && content !== "" && { content }),
    ...(reason !== undefined && reason !== "" && { reason }),
    origin: input.origin,
  });
}

/**
 * Reads the latest `PLANNER_RESPONSE` token counts from an `agy` `transcript.jsonl` tail. A `CHECKPOINT` after it
 * means `agy` has compacted since and made no call yet, so the counts of the call before say nothing of now.
 */
function parseAgyTranscriptUsage(jsonlTail: string): TurnUsage | undefined {
  const lines = jsonlTail.split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const record = parseJsonRecordLine(lines[index] ?? "");
    if (stringField(record, "type") === "CHECKPOINT") {
      return undefined;
    }
    if (record !== undefined && stringField(record, "type") === "PLANNER_RESPONSE") {
      const usage = usageFromPlannerRecord(record);
      if (usage !== undefined) {
        return usage;
      }
    }
  }
  return undefined;
}

/**
 * Reads the head of an `agy` `transcript.jsonl`: the first `PLANNER_RESPONSE`'s input, cache read and cache creation
 * tokens (what the conversation's first model call held) and the length of the `USER_INPUT` recorded before it.
 */
function parseAgyTranscriptHead(jsonlHead: string): AgyTranscriptHead | undefined {
  let firstInputChars: number | undefined;
  for (const line of jsonlHead.split("\n")) {
    const record = parseJsonRecordLine(line);
    const kind = stringField(record, "type");
    if (kind === "USER_INPUT" && firstInputChars === undefined) {
      firstInputChars = stringField(record, "content")?.length ?? 0;
    } else if (kind === "PLANNER_RESPONSE") {
      const tokens =
        (numberField(record, "input_tokens") ?? 0) +
        (numberField(record, "cache_read_tokens") ?? 0) +
        (numberField(record, "cache_creation_tokens") ?? 0);
      if (tokens > 0) {
        return { firstCallTokens: tokens, firstInputChars };
      }
    }
  }
  return undefined;
}

export type { QueueOperationInput, TranscriptLineInput, TranscriptOwner };
export {
  lastUuidOfTranscript,
  messageTextOf,
  parseAgyTranscriptHead,
  parseAgyTranscriptUsage,
  queueOperationLineOf,
  transcriptLineOf,
};
