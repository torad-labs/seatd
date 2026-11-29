import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { MODEL_PREFIX } from "./acp-args.policy.ts";
import { compactionLinesOf } from "./acp-compaction.policy.ts";
import { toolResultBlockOf } from "./acp-frames.policy.ts";
import {
  arrayField,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";
import { normalizeTranscriptArgs } from "./acp-subagent-transcript.policy.ts";
import { toolCardOf } from "./acp-tool-cards.policy.ts";
import { transcriptLineOf } from "./acp-transcript.policy.ts";
import type { MirrorChunkOptions, MirrorChunkResult } from "./agy-mirror.types.ts";
import {
  desktopModelFromAgyStep,
  parseIsoTimestampMs,
  stripAgyUserRequest,
} from "./agy-mirror-metadata.policy.ts";

/*
 * Pure translation from `agy`'s native transcript (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`)
 * into Claude Code / Desktop / Splice's shared JSONL format (`~/.claude/projects/<slug>/<id>.jsonl`).
 */

const WATERMARK_GRACE_MS = 2000;
const FALLBACK_ISO_TIMESTAMP = "1970-01-01T00:00:00.000Z";
const INTERRUPTED_TOOL_TEXT = "Interrupted before tool result was recorded.";

/** What translating one step needs beside the step: the calls still open, the model prefix and the server names. */
interface StepContext {
  readonly pendingToolIds: string[];
  readonly prefix: string;
  readonly mcpServerNames: readonly string[];
  uuid(): string;
}

function plannerContentOf(
  record: JsonRecord,
  options: StepContext,
): { readonly content: readonly JsonValue[]; readonly hasToolCalls: boolean } {
  const content: JsonValue[] = [];
  const thinking = stringField(record, "thinking")?.trim() ?? "";
  if (thinking.length > 0) {
    content.push({ type: "thinking", thinking });
  }
  const text = stringField(record, "content") ?? "";
  if (text.length > 0) {
    content.push({ type: "text", text });
  }
  let hasToolCalls = false;
  for (const entry of arrayField(record, "tool_calls").filter(isJsonRecord)) {
    const name = stringField(entry, "name");
    if (name !== undefined && name.length > 0) {
      hasToolCalls = true;
      const toolId = `agy_${options.uuid()}`;
      options.pendingToolIds.push(toolId);
      const rawArgs =
        recordField(entry, "args") ?? recordField(entry, "arguments") ?? recordField(entry, "input");
      let rawInput: JsonRecord = {};
      if (rawArgs !== undefined) {
        rawInput = normalizeTranscriptArgs(rawArgs);
      }
      const card = toolCardOf({ name, title: name, kind: "other", rawInput }, options.mcpServerNames);
      content.push({ type: "tool_use", id: toolId, name: card.name, input: card.input });
    }
  }
  return { content, hasToolCalls };
}

function plannerMessageOf(record: JsonRecord, options: StepContext): JsonRecord | undefined {
  const built = plannerContentOf(record, options);
  if (built.content.length === 0) {
    return undefined;
  }
  let stopReason = "end_turn";
  if (built.hasToolCalls) {
    stopReason = "tool_use";
  }
  const usage = wireObject([
    ["input_tokens", numberField(record, "input_tokens") ?? 0],
    ["output_tokens", numberField(record, "output_tokens") ?? 0],
    ["cache_creation_input_tokens", numberField(record, "cache_creation_tokens") ?? 0],
    ["cache_read_input_tokens", numberField(record, "cache_read_tokens") ?? 0],
  ]);
  return wireObject([
    ["id", `msg_${options.uuid()}`],
    ["type", "message"],
    ["role", "assistant"],
    ["model", desktopModelFromAgyStep(stringField(record, "model"), options.prefix)],
    ["content", built.content],
    ["stop_reason", stopReason],
    ["stop_sequence", null],
    ["usage", usage],
  ]);
}

function toolResultMessageOf(record: JsonRecord, pendingToolIds: string[]): JsonRecord | undefined {
  const toolId = pendingToolIds.shift();
  if (toolId === undefined) {
    return undefined;
  }
  const status = stringField(record, "status")?.toUpperCase() ?? "DONE";
  const isError = status === "ERROR" || status === "FAILED";
  let resultText = stringField(record, "content") ?? "";
  const errorText = stringField(record, "error")?.trim() ?? "";
  if (isError && errorText.length > 0) {
    if (resultText.length === 0) {
      resultText = errorText;
    } else if (!resultText.includes(errorText)) {
      resultText = `${resultText}\n${errorText}`;
    }
  }
  return { role: "user", content: [toolResultBlockOf(toolId, { text: resultText, isError })] };
}

function translateStepRecord(
  record: JsonRecord,
  options: StepContext,
): { readonly type: "user" | "assistant"; readonly message: JsonRecord } | undefined {
  const kind = stringField(record, "type");
  const source = stringField(record, "source");
  if (kind === "USER_INPUT" && source === "USER_EXPLICIT") {
    options.pendingToolIds.length = 0;
    const cleaned = stripAgyUserRequest(stringField(record, "content") ?? "");
    if (cleaned.length === 0) {
      return undefined;
    }
    return { type: "user", message: { role: "user", content: cleaned } };
  }
  if (kind === "PLANNER_RESPONSE" && source === "MODEL") {
    const message = plannerMessageOf(record, options);
    if (message !== undefined) {
      return { type: "assistant", message };
    }
    return undefined;
  }
  if (kind === "GENERIC" && source === "MODEL") {
    const message = toolResultMessageOf(record, options.pendingToolIds);
    if (message !== undefined) {
      return { type: "user", message };
    }
  }
  return undefined;
}

function isBeforeWatermark(record: JsonRecord, minStepTimestampMs: number | undefined): boolean {
  if (minStepTimestampMs === undefined) {
    return false;
  }
  const stepTs = parseIsoTimestampMs(stringField(record, "created_at"));
  return stepTs === undefined || stepTs <= minStepTimestampMs;
}

function interruptedToolsMessageOf(pendingToolIds: readonly string[]): JsonRecord {
  const content: readonly JsonValue[] = pendingToolIds.map((toolId) =>
    wireObject([
      ["type", "tool_result"],
      ["tool_use_id", toolId],
      ["content", INTERRUPTED_TOOL_TEXT],
      ["is_error", true],
    ]),
  );
  return { role: "user", content };
}

/**
 * `agy` compacted here: the mirrored transcript ends here too, with the summary `agy` kept (as much of it as its
 * compact transcript holds) as the start of what follows. The calls still open are ones it no longer holds.
 */
function appendCompaction(
  record: JsonRecord,
  context: {
    readonly options: MirrorChunkOptions;
    readonly pendingToolIds: string[];
    readonly parentUuid: string | null;
    readonly lines: string[];
    readonly timestamp: string;
  },
): string | null {
  const summary = stringField(record, "content") ?? "";
  if (summary.trim().length === 0) {
    return context.parentUuid;
  }
  const summaryUuid = context.options.uuid();
  context.lines.push(
    ...compactionLinesOf({
      owner: context.options.owner,
      previousUuid: context.parentUuid,
      boundaryUuid: context.options.uuid(),
      summaryUuid,
      timestamp: context.timestamp,
      summary,
      preTokens: (numberField(record, "input_tokens") ?? 0) + (numberField(record, "cache_read_tokens") ?? 0),
    }),
  );
  context.pendingToolIds.length = 0;
  return summaryUuid;
}

interface RecordContext {
  readonly options: MirrorChunkOptions;
  readonly pendingToolIds: string[];
  readonly prefix: string;
  readonly parentUuid: string | null;
  readonly lines: string[];
}

/** A new user turn first answers the calls still open as interrupted, so no call is left without its result. */
function appendInterruptedTools(
  record: JsonRecord,
  context: RecordContext,
  timestamp: string,
): string | null {
  const isNewUserTurn =
    stringField(record, "type") === "USER_INPUT" && stringField(record, "source") === "USER_EXPLICIT";
  if (!isNewUserTurn || context.pendingToolIds.length === 0) {
    return context.parentUuid;
  }
  const syntheticUuid = context.options.uuid();
  context.lines.push(
    transcriptLineOf({
      owner: context.options.owner,
      parentUuid: context.parentUuid,
      uuid: syntheticUuid,
      type: "user",
      message: interruptedToolsMessageOf(context.pendingToolIds),
      timestamp,
    }),
  );
  context.pendingToolIds.length = 0;
  return syntheticUuid;
}

function appendRecordLine(record: JsonRecord, context: RecordContext): string | null {
  if (isBeforeWatermark(record, context.options.minStepTimestampMs)) {
    return context.parentUuid;
  }
  const timestamp = stringField(record, "created_at") ?? context.options.now?.() ?? FALLBACK_ISO_TIMESTAMP;
  const nextParent = appendInterruptedTools(record, context, timestamp);
  if (stringField(record, "type") === "CHECKPOINT") {
    return appendCompaction(record, { ...context, parentUuid: nextParent, timestamp });
  }
  const translated = translateStepRecord(record, {
    pendingToolIds: context.pendingToolIds,
    prefix: context.prefix,
    mcpServerNames: context.options.mcpServerNames,
    uuid: context.options.uuid,
  });
  if (translated === undefined) {
    return nextParent;
  }
  const lineUuid = context.options.uuid();
  context.lines.push(
    transcriptLineOf({
      owner: context.options.owner,
      parentUuid: nextParent,
      uuid: lineUuid,
      type: translated.type,
      message: translated.message,
      timestamp,
    }),
  );
  return lineUuid;
}

/** Translates a chunk of `agy` `transcript.jsonl` lines into Claude JSONL lines with unbroken `parentUuid` links. */
function mirrorAgyChunkToClaudeLines(chunk: string, options: MirrorChunkOptions): MirrorChunkResult {
  const lines: string[] = [];
  const pendingToolIds = [...options.initialPendingToolIds];
  const prefix = options.prefix ?? MODEL_PREFIX;
  let parentUuid = options.initialParentUuid;
  for (const rawLine of chunk.split("\n")) {
    const record = parseJsonRecordLine(rawLine);
    if (record !== undefined) {
      parentUuid = appendRecordLine(record, { options, pendingToolIds, prefix, parentUuid, lines });
    }
  }
  return { lines, lastUuid: parentUuid, pendingToolIds };
}

export { mirrorAgyChunkToClaudeLines, WATERMARK_GRACE_MS };
