import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * The conversation as text for a person to keep, as `export_conversation` gives it: what was said, each call with its
 * input and its result, in the order of the Claude transcript, which is the session's whole record.
 */

const SPOKEN: ReadonlySet<string | undefined> = new Set(["user", "assistant"]);
const FILE_WORDS = 6;
const NOT_IN_A_NAME = /[^\p{L}\p{N}]+/gu;
const TWO_DIGITS = 2;

function textOf(content: JsonValue | undefined): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text")?.trim() ?? "")
    .filter((text) => text.length > 0)
    .join("\n");
}

/** What the person typed, each line of it marked. */
function promptText(text: string): string {
  return text
    .split("\n")
    .map((line) => `> ${line}`.trimEnd())
    .join("\n");
}

function blockText(block: JsonRecord, isPersons: boolean): string | undefined {
  const kind = stringField(block, "type");
  if (kind === "tool_use") {
    return `[${stringField(block, "name") ?? "tool"}] ${JSON.stringify(recordField(block, "input") ?? {})}`;
  }
  if (kind === "tool_result") {
    return `[result] ${textOf(block.content)}`.trimEnd();
  }
  const text = stringField(block, "text")?.trim() ?? "";
  if (kind !== "text" || text.length === 0) {
    return undefined;
  }
  if (isPersons) {
    return promptText(text);
  }
  return text;
}

function blocksOf(record: JsonRecord): readonly JsonRecord[] {
  const message = recordField(record, "message");
  const text = stringField(message, "content");
  if (text !== undefined) {
    return [{ type: "text", text }];
  }
  return arrayField(message, "content").filter(isJsonRecord);
}

/** The turns of the session itself: a subagent's have their own record, and a meta line was typed by nobody. */
function spokenIn(records: readonly JsonRecord[]): readonly JsonRecord[] {
  return records.filter(
    (record) =>
      SPOKEN.has(stringField(record, "type")) && record.isSidechain !== true && record.isMeta !== true,
  );
}

function exportedTextOf(records: readonly JsonRecord[]): string {
  return spokenIn(records)
    .flatMap((record) =>
      blocksOf(record).flatMap((block) => blockText(block, stringField(record, "type") === "user") ?? []),
    )
    .map((text) => `${text}\n`)
    .join("\n");
}

function firstPromptOf(records: readonly JsonRecord[]): string {
  for (const record of spokenIn(records)) {
    const text = textOf(recordField(record, "message")?.content);
    if (stringField(record, "type") === "user" && text.length > 0) {
      return text;
    }
  }
  return "";
}

/** The time of the export, in the person's own time zone, and the first words they said. */
function exportedNameOf(records: readonly JsonRecord[], now: number): string {
  const at = new Date(now);
  const two = (value: number): string => String(value).padStart(TWO_DIGITS, "0");
  const day = [at.getFullYear(), two(at.getMonth() + 1), two(at.getDate())].join("-");
  const time = [at.getHours(), at.getMinutes(), at.getSeconds()].map(two).join("");
  const words = firstPromptOf(records).toLowerCase().split(NOT_IN_A_NAME);
  const said = words
    .filter((word) => word.length > 0)
    .slice(0, FILE_WORDS)
    .join("-");
  return `${["conversation", day, time, said].filter((part) => part.length > 0).join("-")}.txt`;
}

export { exportedNameOf, exportedTextOf, textOf };
