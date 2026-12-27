/*
 * A typed clear on a session that runs on a translator (docs/architecture.md section 2.1). Claude Code takes `/clear`,
 * `/reset` and `/new` (words after the name or not) as a clear of the conversation; Desktop recognises the same three
 * names by the same pattern. A translator would pass the words on to its model, so the launcher runs the clear itself
 * by starting a fresh translator on a new conversation, and says to Desktop what Claude Code 2.1.336 says (measured):
 * `conversation_reset` under the old conversation, naming the typed message, then the new conversation's
 * `system:init`, the typed message echoed back, and a `result` under the new conversation. This file is the pure part:
 * which lines are clears, and the frames.
 */

/** A slash command's name, as Desktop reads one off a message: `/name` then a space or the end. */
const COMMAND_NAME = /^\/(?<name>[\w:-]+)(?=\s|$)/u;
const CLEAR_NAMES: ReadonlySet<string> = new Set(["clear", "reset", "new"]);
const NOT_CLEARED_WORDS =
  "The conversation was not cleared: a new conversation could not be started on this model.";

/** A clear the person typed: the line as Desktop sent it, and its message's uuid. */
interface TypedClear {
  readonly line: string;
  readonly uuid: string;
}

function isRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parsedRecord(line: string): Readonly<Record<string, unknown>> | undefined {
  try {
    const parsed: unknown = JSON.parse(line);
    if (isRecord(parsed)) {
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

/** The text a message's content holds: the string, or its one text block. */
function textOf(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content) || content.length !== 1) {
    return undefined;
  }
  const [block] = content;
  if (isRecord(block) && block.type === "text" && typeof block.text === "string") {
    return block.text;
  }
  return undefined;
}

/**
 * The clear in `line`, when it is a message a person typed whose words are `/clear`, `/reset` or `/new`. A message
 * from another session (`origin.kind` other than `human`) is not one: it reaches the model as words, as on Claude Code.
 */
function typedClearOf(line: string): TypedClear | undefined {
  if (!(line.includes('"user"') && line.includes("/"))) {
    return undefined;
  }
  const parsed = parsedRecord(line);
  if (parsed?.type !== "user" || typeof parsed.uuid !== "string" || parsed.uuid.length === 0) {
    return undefined;
  }
  const { origin, message } = parsed;
  if (isRecord(origin) && origin.kind !== "human") {
    return undefined;
  }
  if (!isRecord(message)) {
    return undefined;
  }
  const name = COMMAND_NAME.exec(textOf(message.content)?.trim() ?? "")?.groups?.name;
  if (name === undefined || !CLEAR_NAMES.has(name)) {
    return undefined;
  }
  return { line, uuid: parsed.uuid };
}

/** What Claude Code says first on a clear, under the conversation it leaves. */
function conversationResetFrame(
  clear: TypedClear,
  ids: { readonly oldId: string; readonly newId: string; readonly now: string },
): string {
  return JSON.stringify(
    Object.fromEntries([
      ["type", "conversation_reset"],
      ["new_conversation_id", ids.newId],
      ["uuid", ids.newId],
      ["trigger", "clear"],
      ["user_message_uuid", clear.uuid],
      ["timestamp", ids.now],
      ["session_id", ids.oldId],
    ]),
  );
}

/** The typed message echoed back under the new conversation, as Claude Code echoes a command it ran. */
function clearEchoFrame(clear: TypedClear, newId: string): string {
  const typed = parsedRecord(clear.line) ?? {};
  return JSON.stringify({
    ...typed,
    ...Object.fromEntries([
      ["session_id", newId],
      ["parent_tool_use_id", null],
      ["isReplay", true],
    ]),
  });
}

/** The `result` that ends the clear, under the new conversation. */
function clearResultFrame(clear: TypedClear, ids: { readonly newId: string; readonly uuid: string }): string {
  return JSON.stringify(
    Object.fromEntries([
      ["type", "result"],
      ["subtype", "success"],
      ["is_error", false],
      ["duration_ms", 0],
      ["duration_api_ms", 0],
      ["num_turns", 0],
      ["result", ""],
      ["stop_reason", null],
      ["total_cost_usd", 0],
      ["user_message_uuid", clear.uuid],
      ["uuid", ids.uuid],
      ["session_id", ids.newId],
    ]),
  );
}

/**
 * The `result` Desktop is given when the clear could not be run: the session stays on its conversation, or, when
 * `unstartedModel` is given, no program could be started at all, neither a fresh one for it nor the one before.
 */
function notClearedFrame(
  clear: TypedClear,
  ids: { readonly oldId: string; readonly uuid: string; readonly reason?: string },
  unstartedModel?: string,
): string {
  let words = ids.reason ?? NOT_CLEARED_WORDS;
  if (unstartedModel !== undefined) {
    words = `The conversation was not cleared: neither a new program for ${unstartedModel} nor the one before could be started.`;
  }
  return JSON.stringify(
    Object.fromEntries([
      ["type", "result"],
      ["subtype", "error_during_execution"],
      ["is_error", true],
      ["duration_ms", 0],
      ["duration_api_ms", 0],
      ["num_turns", 0],
      ["result", words],
      ["errors", [words]],
      ["user_message_uuid", clear.uuid],
      ["uuid", ids.uuid],
      ["session_id", ids.oldId],
    ]),
  );
}

export type { TypedClear };
export { clearEchoFrame, clearResultFrame, conversationResetFrame, notClearedFrame, typedClearOf };
