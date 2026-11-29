import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, parseJsonRecordLine, recordField, wireObject } from "./acp-json.policy.ts";

/*
 * Lines of a Claude transcript as a bridge writes them, for the transcript repair's tests: turns chained by
 * `parentUuid`, tool calls and their results, and a compaction boundary, each at a moment of the conversation.
 */

const OWNER = { sessionId: "claude-1", cwd: "/work", version: "2.1.0", entrypoint: "claude-desktop" };
const BASE_MS = Date.parse("2026-11-23T10:00:00.000Z");
const SECOND_MS = 1000;

/** Moments of the conversation, in seconds from its start. `agy` compacted at `COMPACTED`. */
const OLD_BOUNDARY = 5;
const EARLY = 10;
const MIDWAY = 20;
const LATE = 90;
const COMPACTED = 100;
const JUST_AFTER = 101;
const AFTER = 150;
const LATER = 160;
const LATEST = 170;

/** The ISO time `seconds` after the start of the conversation. */
function at(seconds: number): string {
  return new Date(BASE_MS + seconds * SECOND_MS).toISOString();
}

function turn(
  type: "user" | "assistant",
  options: { readonly uuid: string; readonly parent: string | null; readonly seconds: number },
  content: JsonValue,
): string {
  return JSON.stringify({
    parentUuid: options.parent,
    isSidechain: false,
    type,
    message: { role: type, content },
    uuid: options.uuid,
    timestamp: at(options.seconds),
    ...OWNER,
  });
}

function said(uuid: string, parent: string | null, seconds: number): string {
  return turn("assistant", { uuid, parent, seconds }, [{ type: "text", text: `said ${uuid}` }]);
}

function called(uuid: string, parent: string | null, seconds: number, toolUseId: string): string {
  return turn("assistant", { uuid, parent, seconds }, [
    { type: "tool_use", id: toolUseId, name: "Bash", input: {} },
  ]);
}

function answered(
  uuid: string,
  parent: string | null,
  seconds: number,
  result: { readonly toolUseId: string; readonly content?: JsonValue; readonly isError?: boolean },
): string {
  const block = wireObject([
    ["type", "tool_result"],
    ["tool_use_id", result.toolUseId],
    ["content", result.content ?? "ok"],
    ["is_error", result.isError ?? false],
  ]);
  return turn("user", { uuid, parent, seconds }, [block]);
}

function boundary(uuid: string, seconds: number): string {
  return JSON.stringify({
    parentUuid: null,
    type: "system",
    subtype: "compact_boundary",
    timestamp: at(seconds),
    uuid,
    ...OWNER,
  });
}

function recordsOf(lines: readonly string[]): readonly JsonRecord[] {
  return lines.map((line) => parseJsonRecordLine(line) ?? {});
}

/** The `uuid` of each line, in order: where the boundary and summary went in. */
function uuidsOf(lines: readonly string[]): readonly unknown[] {
  return recordsOf(lines).map((record) => record.uuid);
}

function lineWithUuid(lines: readonly string[], uuid: string): JsonRecord | undefined {
  return recordsOf(lines).find((record) => record.uuid === uuid);
}

/** A line's message content: the summary's text, or a turn's blocks. */
function contentOf(record: JsonRecord | undefined): JsonValue | undefined {
  return recordField(record, "message")?.content;
}

/** What the first tool result of a line says. */
function resultContentOf(record: JsonRecord | undefined): JsonValue | undefined {
  const [first] = arrayField(recordField(record, "message"), "content");
  if (isJsonRecord(first)) {
    return first.content;
  }
  return undefined;
}

export {
  AFTER,
  answered,
  at,
  BASE_MS,
  boundary,
  COMPACTED,
  called,
  contentOf,
  EARLY,
  JUST_AFTER,
  LATE,
  LATER,
  LATEST,
  lineWithUuid,
  MIDWAY,
  OLD_BOUNDARY,
  recordsOf,
  resultContentOf,
  SECOND_MS,
  said,
  uuidsOf,
};
