import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";

/*
 * Pure inspection and response-rewriting helpers for enforcing requested `model` and `effort` on
 * `ccd_session.start_session`: Desktop's `childModel` / `childEffort` only rank built-in Anthropic families
 * (`haiku`/`sonnet`/`opus`/`fable`) and cap effort at the parent's level, silently dropping values whenever
 * the parent or requested model is a gateway ID. These helpers identify enforceable `start_session` calls,
 * compare model IDs (ignoring `[1m]` suffixes) and effort levels, compose the replay brief, and annotate replies.
 */

const CONTEXT_SUFFIX_PATTERN = /\[[^\]]*\]$/u;
const ASSISTANT_LINE = "[assistant] ";
const LOCAL_SESSION_ID_PATTERN = /\bsession_id:\s*(?<id>local_[a-zA-Z0-9-]+)\b/u;

interface StartSessionModelIntent {
  readonly requestedModel: string | undefined;
  readonly requestedEffort: string | undefined;
  readonly prompt: string;
  readonly background: string | undefined;
}

interface SessionConfigSnapshot {
  readonly model: string | undefined;
  readonly effort: string | undefined;
}

/** Desktop's lifecycle view of a session from `get_session`: `starting` until its brief is delivered, then `isRunning` per turn. */
interface SessionStatusSnapshot {
  readonly isStarting: boolean;
  readonly isRunning: boolean;
}

/*
 * The initiation that only proposes a card and starts nothing. An `offer` starts a session once the user picks "New
 * session", and its reply then names the started child, so it is enforced like any start; when the user keeps the
 * work instead, the reply names no child and nothing is done.
 */
const CARD_ONLY_INITIATION = "own_initiative";

/*
 * Desktop's `send_message` refusals that clear on their own: the child is still starting (its own brief not yet
 * delivered), or the app could not hand the message to the child's turn right now. Refusals that never clear
 * (unknown or archived session, missing arguments, self-send) are not retried.
 */
const TRANSIENT_SEND_REFUSALS = ["is still starting", "Message not delivered to session "] as const;

function trimmedField(record: JsonRecord, key: string): string | undefined {
  const value = stringField(record, key)?.trim();
  if (value !== undefined && value.length > 0) {
    return value;
  }
  return undefined;
}

/** The arguments of a `ccd_session` `tools/call` of `toolName`, or `undefined` for any other message. */
function toolCallArgsOf(serverName: string, message: JsonRecord, toolName: string): JsonRecord | undefined {
  if (serverName !== "ccd_session" || stringField(message, "method") !== "tools/call") {
    return undefined;
  }
  const params = recordField(message, "params");
  if (stringField(params, "name") !== toolName) {
    return undefined;
  }
  return recordField(params, "arguments");
}

/** The model and effort a start's arguments ask for with their brief, when there is something to enforce. */
function modelIntentOfArgs(args: JsonRecord): StartSessionModelIntent | undefined {
  const requestedModel = trimmedField(args, "model");
  const requestedEffort = trimmedField(args, "effort");
  const prompt = trimmedField(args, "prompt") ?? "";
  const isEnforceable =
    (requestedModel !== undefined || requestedEffort !== undefined) &&
    prompt.length > 0 &&
    stringField(args, "context") !== "fork" &&
    stringField(args, "target") !== "cloud";
  if (!isEnforceable) {
    return undefined;
  }
  return { requestedModel, requestedEffort, prompt, background: trimmedField(args, "background") };
}

/**
 * Extracts an enforceable `start_session` model/effort request that starts a session now, or `undefined` when the
 * call should pass untouched. A proposal and the start of one are enforced by the proposal tracker instead
 * (`acp-start-session-proposals.service.ts`), which knows the brief the proposal carried.
 */
function startSessionModelIntentOf(
  serverName: string,
  message: JsonRecord,
): StartSessionModelIntent | undefined {
  const args = toolCallArgsOf(serverName, message, "start_session");
  if (
    args === undefined ||
    stringField(args, "initiation") === CARD_ONLY_INITIATION ||
    stringField(args, "proposal_id") !== undefined
  ) {
    return undefined;
  }
  return modelIntentOfArgs(args);
}

/** Extracts the first text content block from a JSON-RPC MCP `tools/call` reply. */
function mcpReplyTextOf(reply: JsonRecord | undefined): string {
  const result = recordField(reply, "result");
  for (const block of arrayField(result, "content")) {
    if (isJsonRecord(block) && stringField(block, "type") === "text") {
      const text = stringField(block, "text");
      if (text !== undefined) {
        return text;
      }
    }
  }
  return "";
}

/** True when an MCP `tools/call` JSON-RPC reply returned a protocol or tool error. */
function isMcpReplyError(reply: JsonRecord | undefined): boolean {
  if (reply === undefined || recordField(reply, "error") !== undefined) {
    return true;
  }
  return recordField(reply, "result")?.isError === true;
}

/** Parses the created `local_...` child session id from a `ccd_session.start_session` reply. */
function startedSessionIdOf(reply: JsonRecord | undefined): string | undefined {
  if (isMcpReplyError(reply)) {
    return undefined;
  }
  return LOCAL_SESSION_ID_PATTERN.exec(mcpReplyTextOf(reply))?.groups?.id;
}

/** Parses the JSON object a `ccd_session_mgmt.get_session` reply carries in its text block. */
function sessionInfoOf(reply: JsonRecord | undefined): JsonRecord | undefined {
  if (isMcpReplyError(reply)) {
    return undefined;
  }
  const text = mcpReplyTextOf(reply).trim();
  if (text.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (isJsonRecord(parsed)) {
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

/** Parses `model` and `effort` from a `ccd_session_mgmt.get_session` JSON reply. */
function sessionConfigFromReply(reply: JsonRecord | undefined): SessionConfigSnapshot {
  const session = sessionInfoOf(reply);
  if (session === undefined) {
    return { model: undefined, effort: undefined };
  }
  return { model: trimmedField(session, "model"), effort: trimmedField(session, "effort") };
}

/** Parses `starting` and `isRunning` from a `ccd_session_mgmt.get_session` JSON reply; absent fields read as false. */
function sessionStatusFromReply(reply: JsonRecord | undefined): SessionStatusSnapshot {
  const session = sessionInfoOf(reply);
  return { isStarting: session?.starting === true, isRunning: session?.isRunning === true };
}

/** True when a `send_message` reply is a refusal that clears on its own, so the send is worth repeating. */
function isTransientSendRefusal(reply: JsonRecord | undefined): boolean {
  if (!isMcpReplyError(reply)) {
    return false;
  }
  const text = mcpReplyTextOf(reply);
  return TRANSIENT_SEND_REFUSALS.some((marker) => text.includes(marker));
}

/** The id Desktop's model picker knows: a model's name without a context-window suffix like `[1m]`, which it refuses. */
function pickerModelIdOf(model: string): string {
  return model.trim().replace(CONTEXT_SUFFIX_PATTERN, "");
}

/** Compares two model IDs ignoring trailing Desktop context-window suffixes like `[1m]`. */
function isSameModelId(actual: string | undefined, requested: string): boolean {
  if (actual === undefined || actual.trim().length === 0) {
    return false;
  }
  const normActual = actual.trim().replace(CONTEXT_SUFFIX_PATTERN, "").toLowerCase();
  const normRequested = requested.trim().replace(CONTEXT_SUFFIX_PATTERN, "").toLowerCase();
  return normActual === normRequested;
}

/** Compares two Desktop effort levels case-insensitively. */
function isSameEffort(actual: string | undefined, requested: string): boolean {
  if (actual === undefined || actual.trim().length === 0) {
    return false;
  }
  return actual.trim().toLowerCase() === requested.trim().toLowerCase();
}

/**
 * Whether a `ccd_session_mgmt.list_events` rendering holds a reply of the session's own: an `[assistant]` message
 * that is more than a tool call.
 */
function hasAssistantReply(events: string): boolean {
  return events
    .split("\n")
    .some((line) => line.startsWith(ASSISTANT_LINE) && !line.startsWith(`${ASSISTANT_LINE}(called `));
}

/** Composes the replay task message sent after `set_session_model` + `clear_session`. */
function replayBriefOf(intent: StartSessionModelIntent): string {
  if (intent.background === undefined) {
    return intent.prompt;
  }
  return `Background:\n${intent.background}\n\nTask:\n${intent.prompt}`;
}

/** Appends a note to the first text block of an MCP `tools/call` reply without mutating the original. */
function appendNoteToMcpReply(reply: JsonRecord, note: string): JsonRecord {
  const result = recordField(reply, "result");
  if (result === undefined) {
    return reply;
  }
  const content = arrayField(result, "content");
  let hasAppended = false;
  const nextContent: JsonValue[] = content.map((block) => {
    if (!hasAppended && isJsonRecord(block) && stringField(block, "type") === "text") {
      hasAppended = true;
      return { ...block, text: `${stringField(block, "text") ?? ""}${note}` };
    }
    return block;
  });
  if (!hasAppended) {
    nextContent.push({ type: "text", text: note.trim() });
  }
  return { ...reply, result: { ...result, content: nextContent } };
}

export type { SessionConfigSnapshot, StartSessionModelIntent };
export {
  appendNoteToMcpReply,
  CARD_ONLY_INITIATION,
  hasAssistantReply,
  isMcpReplyError,
  isSameEffort,
  isSameModelId,
  isTransientSendRefusal,
  mcpReplyTextOf,
  modelIntentOfArgs,
  pickerModelIdOf,
  replayBriefOf,
  sessionConfigFromReply,
  sessionStatusFromReply,
  startedSessionIdOf,
  startSessionModelIntentOf,
  toolCallArgsOf,
  trimmedField,
};
