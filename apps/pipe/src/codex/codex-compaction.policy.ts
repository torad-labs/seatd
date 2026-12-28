import type { JsonRecord, JsonValue } from "../acp/acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  numberField,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "../acp/acp-json.policy.ts";
import { isBoundary } from "../acp/acp-transcript-compaction-repair.policy.ts";
import type { CodexCompactionLog, CodexCompactionSource } from "./codex-compaction.types.ts";

/*
 * Codex compacts its own thread and keeps its summary encrypted, readable only by OpenAI. What it keeps in the clear
 * is the user's messages. The Claude transcript of the same conversation ends there too, and the text that starts
 * what follows is built from what can be read: that Codex compacted, the user's messages it kept, where the work
 * stood, and where the earlier turns are. No summary is invented.
 */

const MAX_MESSAGE_CHARS = 2000;
const MAX_MESSAGES_CHARS = 16_000;
const MAX_REPLY_CHARS = 4000;
const OPENING =
  "Codex compacted the conversation here. Its own summary of what it dropped is encrypted and cannot be read, so what follows is what Codex kept in the clear.";

function clipped(text: string, limit: number): string {
  if (text.length <= limit) {
    return text;
  }
  return `${text.slice(0, limit)}...`;
}

function textOfBlocks(content: JsonValue | undefined, blockTypes: readonly string[]): string {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content.filter(isJsonRecord)) {
    const text = stringField(block, "text");
    if (blockTypes.includes(stringField(block, "type") ?? "") && text !== undefined) {
      parts.push(text);
    }
  }
  return parts.join("\n").trim();
}

/**
 * The user's own messages in a rollout `compacted` line's `replacement_history`, oldest first. Its metadata marks
 * them with a `user_input_order`; the instructions and environment Codex injects as user messages have none.
 */
function retainedUserMessagesOf(payload: JsonRecord): string[] {
  const history = arrayField(payload, "replacement_history");
  const metadata = arrayField(payload, "replacement_history_metadata");
  const hasMetadata = metadata.length === history.length;
  const messages: string[] = [];
  for (const [index, entry] of history.entries()) {
    const isUserMessage =
      isJsonRecord(entry) &&
      stringField(entry, "type") === "message" &&
      stringField(entry, "role") === "user";
    const entryMetadata = metadata[index];
    const isUserInput =
      !hasMetadata ||
      (isJsonRecord(entryMetadata) && numberField(entryMetadata, "user_input_order") !== undefined);
    if (isUserMessage && isUserInput) {
      const text = textOfBlocks(entry.content, ["input_text"]);
      if (text.length > 0) {
        messages.push(text);
      }
    }
  }
  return messages;
}

function timeOf(record: JsonRecord | undefined): number | undefined {
  const parsed = Date.parse(stringField(record, "timestamp") ?? "");
  if (Number.isNaN(parsed)) {
    return undefined;
  }
  return parsed;
}

function isCompactionOfTurn(payload: JsonRecord, turnId: string): boolean {
  const resume = recordField(payload, "resume_metadata");
  return (
    stringField(resume, "last_started_turn_id") === turnId ||
    stringField(recordField(resume, "turn_attribution"), "turn_id") === turnId ||
    stringField(recordField(payload, "latest_token_usage_record"), "turn_id") === turnId
  );
}

function assistantReplyOf(payload: JsonRecord): string | undefined {
  if (stringField(payload, "type") !== "message" || stringField(payload, "role") !== "assistant") {
    return undefined;
  }
  const text = textOfBlocks(payload.content, ["output_text"]);
  if (text.length === 0) {
    return undefined;
  }
  return text;
}

/**
 * The compaction of `turnId` in the end of a rollout file: the user's messages it kept, Codex's last reply before
 * it, and when it was written. The last one wins when a turn compacted twice. Undefined when the line is not there.
 */
function rolloutCompactionOf(rolloutTail: string, turnId: string): CodexCompactionSource | undefined {
  let lastReply: string | undefined;
  let found: CodexCompactionSource | undefined;
  for (const rawLine of rolloutTail.split("\n")) {
    const record = parseJsonRecordLine(rawLine);
    const payload = recordField(record, "payload");
    const kind = stringField(record, "type");
    if (payload !== undefined && kind === "response_item") {
      lastReply = assistantReplyOf(payload) ?? lastReply;
    } else if (payload !== undefined && kind === "compacted" && isCompactionOfTurn(payload, turnId)) {
      found = { userMessages: retainedUserMessagesOf(payload), lastReply, createdAtMs: timeOf(record) };
    }
  }
  return found;
}

/**
 * A line Claude Code wrote for itself, as a command's caveat: a message somebody sent is recorded with its origin,
 * and a schedule's wake-up, which the model was given, with what woke it.
 */
function isOwnNote(record: JsonRecord): boolean {
  return (
    record.isMeta === true &&
    recordField(record, "origin") === undefined &&
    typeof record.wakeupSource !== "string"
  );
}

/**
 * A user line of the Claude transcript that is a message Codex was given: no tool result, summary or note of Claude
 * Code's own. A peer's message and a program's notice are recorded as meta lines too, and Codex keeps both.
 */
function userMessageTextOf(record: JsonRecord): string | undefined {
  const content = recordField(record, "message")?.content;
  if (record.isCompactSummary === true || isOwnNote(record)) {
    return undefined;
  }
  const blocks = Array.isArray(content) && content.filter(isJsonRecord);
  if (blocks !== false && blocks.some((block) => stringField(block, "type") === "tool_result")) {
    return undefined;
  }
  const text = textOfBlocks(content, ["text"]);
  if (text.length === 0) {
    return undefined;
  }
  return text;
}

/**
 * The user's messages and the last assistant reply the bridge itself wrote to the Claude transcript since its last
 * compaction: the same messages Codex kept, for when the rollout cannot be read yet.
 */
function transcriptCompactionOf(jsonl: string | undefined): CodexCompactionSource {
  let userMessages: string[] = [];
  let lastReply: string | undefined;
  for (const rawLine of (jsonl ?? "").split("\n")) {
    const record = parseJsonRecordLine(rawLine) ?? {};
    const kind = stringField(record, "type");
    if (isBoundary(record)) {
      userMessages = [];
      lastReply = undefined;
    } else if (kind === "user") {
      const text = userMessageTextOf(record);
      if (text !== undefined) {
        userMessages.push(text);
      }
    } else if (kind === "assistant") {
      const text = textOfBlocks(recordField(record, "message")?.content, ["text"]);
      if (text.length > 0) {
        lastReply = text;
      }
    }
  }
  return { userMessages, lastReply, createdAtMs: undefined };
}

/** The numbered messages, newest kept when they overflow, with a line saying how many older ones were left out. */
function numberedMessagesOf(messages: readonly string[]): string {
  const kept: string[] = [];
  let used = 0;
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const entry = `${index + 1}. ${clipped(messages[index] ?? "", MAX_MESSAGE_CHARS)}`;
    if (kept.length > 0 && used + entry.length > MAX_MESSAGES_CHARS) {
      kept.unshift(`(${index + 1} earlier messages left out)`);
      break;
    }
    kept.unshift(entry);
    used += entry.length;
  }
  return kept.join("\n\n");
}

/** The text that starts the conversation after a Codex compaction, in place of the summary Codex keeps encrypted. */
function codexCompactionSummaryOf(source: CodexCompactionSource, transcriptPath: string | undefined): string {
  const sections = [OPENING];
  if (source.userMessages.length > 0) {
    sections.push(
      `The user's messages Codex kept, oldest first:\n\n${numberedMessagesOf(source.userMessages)}`,
    );
  }
  if (source.lastReply !== undefined) {
    sections.push(
      `Where the work stood, Codex's last reply before it compacted:\n\n${clipped(source.lastReply, MAX_REPLY_CHARS)}`,
    );
  }
  let where = "this conversation's Claude transcript, before this point";
  if (transcriptPath !== undefined) {
    where = `this conversation's Claude transcript, ${transcriptPath}`;
  }
  sections.push(`The full earlier turns can be read in ${where}.`);
  return sections.join("\n\n");
}

/**
 * Whether a compaction Codex reported is one not yet written, and the log after it. Newer servers send a
 * `contextCompaction` item and may also send the deprecated `thread/compacted`; older ones send only the notice.
 * Once an item is seen the notices are dropped, and an item that follows its own turn's notice is the same compaction.
 */
function admitCompaction(
  log: CodexCompactionLog,
  event: { readonly turnId: string | undefined; readonly via: "item" | "notice" },
): { readonly isNew: boolean; readonly log: CodexCompactionLog } {
  if (event.via === "notice" && log.hasItems) {
    return { isNew: false, log };
  }
  const hasItems = log.hasItems || event.via === "item";
  if (event.via === "item" && log.lastVia === "notice" && log.lastTurnId === event.turnId) {
    return { isNew: false, log: { hasItems, lastVia: "item", lastTurnId: event.turnId } };
  }
  return { isNew: true, log: { hasItems, lastVia: event.via, lastTurnId: event.turnId } };
}

export { admitCompaction, codexCompactionSummaryOf, rolloutCompactionOf, transcriptCompactionOf };
