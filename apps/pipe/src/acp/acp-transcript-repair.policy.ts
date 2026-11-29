import type { JsonRecord, JsonValue } from "./acp.types.ts";
import type { Compaction } from "./acp-compaction.types.ts";
import { toolResultBlockOf } from "./acp-frames.policy.ts";
import { isJsonRecord, parseJsonRecordLine, recordField } from "./acp-json.policy.ts";
import { compactionRepairOf, isBoundary } from "./acp-transcript-compaction-repair.policy.ts";

/*
 * Mends a Claude transcript an earlier bridge left unusable, before a bridge opens it again. Two defects: it ran on
 * past `agy`'s last compaction (see `acp-transcript-compaction-repair.policy.ts`), and a failed tool's result was
 * written with no content, which the Anthropic API refuses with a 400 for the whole conversation. Each failed result
 * with no content after the last boundary says what the bridge now writes for one. A transcript with neither defect
 * comes back unchanged, and a repaired one needs nothing a second time.
 */

/** What a failed tool's empty result says, exactly as the bridge writes one now. */
const FAILED_RESULT_CONTENT: JsonValue | undefined = toolResultBlockOf("", {
  text: "",
  isError: true,
}).content;

interface TranscriptRepairInput {
  /** The transcript's lines, without the empty string after its final newline. */
  readonly lines: readonly string[];
  /** `agy`'s last compaction of this conversation, when it compacted at all. */
  readonly compaction: Compaction | undefined;
  /** The session a boundary is written for when no line of the transcript names one. */
  readonly fallbackSessionId: string;
  readonly boundaryUuid: string;
  readonly summaryUuid: string;
}

interface TranscriptRepair {
  readonly lines: readonly string[];
  readonly isChanged: boolean;
  readonly filledResults: number;
  /** Where the boundary went in, counted from 1, when one did. */
  readonly boundaryLine: number | undefined;
  readonly reparented: number;
}

function isBlankText(block: JsonValue): boolean {
  return (
    isJsonRecord(block) &&
    block.type === "text" &&
    (typeof block.text !== "string" || block.text.trim().length === 0)
  );
}

function isEmptyContent(content: JsonValue | undefined): boolean {
  if (content === undefined || content === null) {
    return true;
  }
  if (typeof content === "string") {
    return content.trim().length === 0;
  }
  if (Array.isArray(content)) {
    return content.every(isBlankText);
  }
  return false;
}

function isEmptyFailedResult(block: JsonValue): block is JsonRecord {
  return (
    isJsonRecord(block) &&
    block.type === "tool_result" &&
    block.is_error === true &&
    isEmptyContent(block.content)
  );
}

/** The line with each empty failed result filled, and how many were. */
function filledLineOf(text: string): { readonly text: string; readonly filled: number } {
  if (!text.includes('"is_error"')) {
    return { text, filled: 0 };
  }
  const line = parseJsonRecordLine(text);
  const message = recordField(line, "message");
  const content = message?.content;
  if (line === undefined || message === undefined || !Array.isArray(content)) {
    return { text, filled: 0 };
  }
  const filled = content.filter(isEmptyFailedResult).length;
  if (filled === 0) {
    return { text, filled: 0 };
  }
  const blocks = content.map((block): JsonValue => {
    if (isEmptyFailedResult(block)) {
      return { ...block, content: FAILED_RESULT_CONTENT ?? null };
    }
    return block;
  });
  return { text: JSON.stringify({ ...line, message: { ...message, content: blocks } }), filled };
}

function lastBoundaryIndexOf(lines: readonly string[]): number {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const text = lines[index] ?? "";
    if (text.includes('"compact_boundary"') && isBoundary(parseJsonRecordLine(text))) {
      return index;
    }
  }
  return -1;
}

function fillEmptyFailedResults(lines: readonly string[]): {
  readonly lines: string[];
  readonly filled: number;
} {
  const start = lastBoundaryIndexOf(lines) + 1;
  let filled = 0;
  const repaired = lines.map((text, index) => {
    if (index < start) {
      return text;
    }
    const line = filledLineOf(text);
    filled += line.filled;
    return line.text;
  });
  return { lines: repaired, filled };
}

/** The transcript with both defects mended, and what changed. */
function repairTranscriptLines(input: TranscriptRepairInput): TranscriptRepair {
  let { lines } = input;
  let boundaryLine: number | undefined;
  let reparented = 0;
  if (input.compaction !== undefined) {
    const compacted = compactionRepairOf({
      lines,
      records: lines.map(parseJsonRecordLine),
      compaction: input.compaction,
      fallbackSessionId: input.fallbackSessionId,
      boundaryUuid: input.boundaryUuid,
      summaryUuid: input.summaryUuid,
    });
    if (compacted !== undefined) {
      ({ lines, boundaryLine, reparented } = compacted);
    }
  }
  const filled = fillEmptyFailedResults(lines);
  return {
    lines: filled.lines,
    isChanged: boundaryLine !== undefined || filled.filled > 0,
    filledResults: filled.filled,
    boundaryLine,
    reparented,
  };
}

/**
 * Where `agy` stands in the transcript once its own compaction is in it. The session map's `lastSyncedUuid` is the
 * last line `agy` was handed; what follows it is handed to `agy` as another model's turns. The compaction put in
 * is `agy`'s, and holds everything `agy` had before it, so when `agy`'s last line is before it (or none was
 * recorded) `agy` stands at the summary, and only what comes after the summary is anyone else's. Undefined when the
 * map needs no change: no compaction went in, or `agy` had already seen past it.
 */
function syncedUuidAfterMend(
  repair: TranscriptRepair,
  options: { readonly summaryUuid: string; readonly lastSyncedUuid: string | null },
): string | undefined {
  if (repair.boundaryLine === undefined) {
    return undefined;
  }
  if (options.lastSyncedUuid === null) {
    return options.summaryUuid;
  }
  const { lastSyncedUuid } = options;
  const synced = repair.lines.findIndex(
    (text) => text.includes(lastSyncedUuid) && parseJsonRecordLine(text)?.uuid === lastSyncedUuid,
  );
  if (synced !== -1 && synced < repair.boundaryLine - 1) {
    return options.summaryUuid;
  }
  return undefined;
}

export type { TranscriptRepair, TranscriptRepairInput };
export { repairTranscriptLines, syncedUuidAfterMend };
