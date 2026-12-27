/*
 * Pure turn extraction across JSONL transcript formats: Claude Code (`processRecords`), OpenAI/standard chat JSONL,
 * Codex rollouts (`dayFolders`), and Gemini/Google GenAI (`role: "model"`, `parts: [{ text }]`).
 */

type TurnRole = "user" | "assistant";

interface Turn {
  readonly role: TurnRole;
  readonly text: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isTurnRole(value: unknown): value is TurnRole {
  return value === "user" || value === "assistant";
}

function normalizedRoleOf(value: unknown): TurnRole | undefined {
  if (isTurnRole(value)) {
    return value;
  }
  if (value === "model") {
    return "assistant";
  }
  return undefined;
}

/** Blocks that are no words of the turn: a model's reasoning, and tool calls and results, whatever text they carry. */
const UNSPOKEN_BLOCKS: ReadonlySet<unknown> = new Set([
  "thinking",
  "reasoning",
  "redacted_thinking",
  "tool_use",
  "tool_call",
  "tool_result",
]);

function containsToolUse(content: unknown): boolean {
  if (!Array.isArray(content)) {
    return false;
  }
  const blocks: unknown[] = content;
  return blocks.some(
    (block: unknown): boolean =>
      isRecord(block) &&
      (block.type === "tool_use" || block.type === "tool_call" || block.functionCall !== undefined),
  );
}

/** Whether a record or its message calls tools beside its content, as OpenAI's `tool_calls` and `function_call` do. */
function callsTools(holder: Record<string, unknown>): boolean {
  const { tool_calls: toolCalls, function_call: functionCall } = holder;
  return (Array.isArray(toolCalls) && toolCalls.length > 0) || isRecord(functionCall);
}

/** Whether a block holds words of the turn: not a GenAI `thought` part, nor a reasoning or tool block. */
function isSpoken(block: unknown): block is { readonly text: string } {
  return (
    isRecord(block) &&
    block.thought !== true &&
    !UNSPOKEN_BLOCKS.has(block.type) &&
    typeof block.text === "string" &&
    block.text.trim().length > 0
  );
}

function arrayContentToText(blocks: readonly unknown[]): string | undefined {
  const parts = blocks.filter(isSpoken).map((block) => block.text);
  if (parts.length === 0) {
    return undefined;
  }
  return parts.join("\n");
}

function contentToText(content: unknown): string | undefined {
  if (typeof content === "string") {
    if (content.trim().length === 0) {
      return undefined;
    }
    return content;
  }
  if (Array.isArray(content)) {
    return arrayContentToText(content);
  }
  if (isRecord(content) && typeof content.text === "string" && content.text.trim().length > 0) {
    return content.text;
  }
  return undefined;
}

/**
 * The turn a record's content holds. An assistant record that calls a tool, in its content or beside it
 * (`isCallingTools`), is a step of a turn still running, not its reply.
 */
function turnOf(
  role: TurnRole,
  content: unknown,
  options: { readonly isCallingTools: boolean } = { isCallingTools: false },
): Turn | undefined {
  const text = contentToText(content);
  if (text === undefined) {
    return undefined;
  }
  if (role === "assistant" && (options.isCallingTools || containsToolUse(content))) {
    return undefined;
  }
  return { role, text };
}

function payloadTurn(payload: unknown): Turn | undefined {
  if (!isRecord(payload)) {
    return undefined;
  }
  if (isTurnRole(payload.role)) {
    return turnOf(payload.role, payload.content, { isCallingTools: callsTools(payload) });
  }
  const { item: eventItem } = payload;
  if (!isRecord(eventItem)) {
    return undefined;
  }
  const { type: itemType, content: itemContent } = eventItem;
  if (itemType !== "AgentMessage" || !Array.isArray(itemContent) || containsToolUse(itemContent)) {
    return undefined;
  }
  const text = arrayContentToText(itemContent);
  if (text === undefined) {
    return undefined;
  }
  return { role: "assistant", text };
}

function queuedCommand(value: Record<string, unknown>): Record<string, unknown> | undefined {
  const { attachment } = value;
  if (value.type !== "attachment" || !isRecord(attachment) || attachment.type !== "queued_command") {
    return undefined;
  }
  if (attachment.commandMode !== undefined && attachment.commandMode !== "prompt") {
    return undefined;
  }
  return attachment;
}

function extractTurn(value: unknown): Turn | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const { message } = value;
  if (isTurnRole(value.type) && isRecord(message)) {
    const msgRole = normalizedRoleOf(message.role);
    if (msgRole !== undefined) {
      return turnOf(msgRole, message.content ?? message.parts ?? message.text, {
        isCallingTools: callsTools(message) || callsTools(value),
      });
    }
  }
  const directRole = normalizedRoleOf(value.role ?? value.author);
  if (directRole !== undefined) {
    return turnOf(directRole, value.content ?? value.parts ?? value.text, {
      isCallingTools: callsTools(value),
    });
  }
  return payloadTurn(value.payload);
}

export function extractUserText(value: unknown): string | undefined {
  const turn = extractTurn(value);
  if (turn?.role === "user") {
    return turn.text;
  }
  if (!isRecord(value)) {
    return undefined;
  }
  const queued = queuedCommand(value);
  if (queued === undefined) {
    return undefined;
  }
  return contentToText(queued.prompt);
}

export function turnIdOf(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  const sourceUuid = queuedCommand(value)?.source_uuid;
  if (typeof sourceUuid === "string" && sourceUuid.length > 0) {
    return sourceUuid;
  }
  const { uuid } = value;
  if (typeof uuid === "string" && uuid.length > 0) {
    return uuid;
  }
  return undefined;
}

export function extractAssistantText(value: unknown): string | undefined {
  const turn = extractTurn(value);
  if (turn?.role === "assistant") {
    return turn.text;
  }
  return undefined;
}
