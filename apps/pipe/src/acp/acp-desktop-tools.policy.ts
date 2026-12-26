import { isHostSession } from "@seatd/protocol/host-session";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";

/*
 * Desktop MCP call refinements for the loopback bridge (`acp-mcp-bridge.adapter.ts`); what a server says of its
 * tools is never touched here.
 * 1. Strips `scope` from a `ccd_turn.update_plan` call that only advances steps, where Desktop expects it omitted.
 * 2. Explains that Claude Desktop session ids look like `local_<uuid>` whenever a bare conversation UUID, `seat_<n>`
 *    seat id, or other non-`local_` id is passed to Desktop session tools (`ccd_session_mgmt`, `ccd_sidebar`,
 *    `ccd_window`).
 * 3. Resolves `session_id: "self"` on `ccd_session_mgmt.list_events` to this Desktop session.
 */

const SESSION_SERVERS: ReadonlySet<string> = new Set([
  "ccd_session_mgmt",
  "ccd_sidebar",
  "ccd_window",
  "ccd_pr",
]);
const SESSION_ARRAY_KEYS: readonly string[] = ["session_ids", "sessionIds"];
const BARE_UUID_PATTERN =
  /^(?:conversation:\/\/)?[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const SEAT_ID_PATTERN = /^seat_[1-9]\d*$/u;
const SESSION_NOT_FOUND_PATTERN = /\bSession (?<id>[^\s"'.]+(?:\.[^\s"'.]+)*) not found\b/u;
const LOCAL_ID_HINT =
  'Desktop session ids look like "local_<uuid>" (call ccd_session_mgmt list_sessions to find them).';

type PreparedDesktopCall =
  | { readonly kind: "call"; readonly message: JsonRecord }
  | { readonly kind: "refused"; readonly reply: JsonRecord };

function isWrongKindDesktopSessionId(candidate: string): boolean {
  const trimmed = candidate.trim();
  return BARE_UUID_PATTERN.test(trimmed) || SEAT_ID_PATTERN.test(trimmed);
}

function wrongKindSessionIdIn(args: JsonRecord): string | undefined {
  const single = stringField(args, "session_id");
  if (single !== undefined && isWrongKindDesktopSessionId(single)) {
    return single.trim();
  }
  for (const key of SESSION_ARRAY_KEYS) {
    for (const entry of arrayField(args, key)) {
      if (typeof entry === "string" && isWrongKindDesktopSessionId(entry)) {
        return entry.trim();
      }
    }
  }
  return undefined;
}

function stripStepOnlyScope(message: JsonRecord, params: JsonRecord, args: JsonRecord): JsonRecord {
  const isStepOnly =
    args.items === undefined &&
    args.scope !== undefined &&
    (args.advance !== undefined || args.done !== undefined || args.start !== undefined);
  if (!isStepOnly) {
    return message;
  }
  const nextArgs = Object.fromEntries(Object.entries(args).filter(([key]) => key !== "scope"));
  return { ...message, params: { ...params, arguments: nextArgs } };
}

const TOOL_USE_ID_META_KEY = "claudecode/toolUseId";
const MAX_TOOL_USE_ID_LENGTH = 256;

function withoutMetaKey(meta: JsonRecord | undefined, key: string): JsonRecord | undefined {
  if (meta === undefined) {
    return undefined;
  }
  const entries = Object.entries(meta).filter(([entryKey]) => entryKey !== key);
  if (entries.length === 0) {
    return undefined;
  }
  return Object.fromEntries(entries);
}

/**
 * Strips any caller-supplied `claudecode/toolUseId` from a `tools/call` and attaches `toolUseId` only when the bridge
 * itself received Desktop's approval for that card. Other `_meta` keys are left intact.
 */
function withApprovedToolUseId(message: JsonRecord, toolUseId: string | undefined): JsonRecord {
  if (stringField(message, "method") !== "tools/call") {
    return message;
  }
  const params = recordField(message, "params");
  if (params === undefined) {
    return message;
  }
  const rawMeta = recordField(params, "_meta");
  const baseMeta = withoutMetaKey(rawMeta, TOOL_USE_ID_META_KEY);
  const canAttach =
    toolUseId !== undefined && toolUseId.length > 0 && toolUseId.length <= MAX_TOOL_USE_ID_LENGTH;
  if (!canAttach && rawMeta?.[TOOL_USE_ID_META_KEY] === undefined) {
    return message;
  }
  const nextParams = Object.fromEntries(Object.entries(params).filter(([key]) => key !== "_meta"));
  if (canAttach) {
    nextParams._meta = { ...baseMeta, [TOOL_USE_ID_META_KEY]: toolUseId };
  } else if (baseMeta !== undefined) {
    nextParams._meta = baseMeta;
  }
  return { ...message, params: nextParams };
}

/** The call with the arguments Desktop put in place of the caller's; unchanged when Desktop put none. */
function withArguments(message: JsonRecord, input: JsonRecord | undefined): JsonRecord {
  if (input === undefined) {
    return message;
  }
  return { ...message, params: { ...recordField(message, "params"), arguments: input } };
}

/** Validates and normalizes an outbound `tools/call` to a Desktop SDK server. */
function prepareDesktopToolCall(
  serverName: string,
  message: JsonRecord,
  hostSessionId?: string,
): PreparedDesktopCall {
  if (stringField(message, "method") !== "tools/call") {
    return { kind: "call", message };
  }
  // Never let an agent claim another card's approval via caller-supplied `claudecode/toolUseId`.
  const sanitized = withApprovedToolUseId(message, undefined);
  const params = recordField(sanitized, "params");
  const args = recordField(params, "arguments");
  if (params === undefined || args === undefined) {
    return { kind: "call", message: sanitized };
  }
  const serverKey = agyCatalogNameOf(serverName);
  if (serverKey === "ccd_turn" && stringField(params, "name") === "update_plan") {
    return { kind: "call", message: stripStepOnlyScope(sanitized, params, args) };
  }
  if (
    serverKey === "ccd_session_mgmt" &&
    params.name === "list_events" &&
    args.session_id === "self" &&
    hostSessionId !== undefined &&
    isHostSession(hostSessionId)
  ) {
    return {
      kind: "call",
      message: {
        ...sanitized,
        params: {
          ...params,
          arguments: wireObject([...Object.entries(args), ["session_id", hostSessionId]]),
        },
      },
    };
  }
  if (SESSION_SERVERS.has(serverKey)) {
    const wrongId = wrongKindSessionIdIn(args);
    if (wrongId !== undefined) {
      const text = `Invalid Desktop session id "${wrongId}": bare UUIDs and seat_N ids are not Claude Desktop session ids. ${LOCAL_ID_HINT}`;
      return {
        kind: "refused",
        reply: wireObject([
          ["jsonrpc", "2.0"],
          ["id", sanitized.id],
          ["result", { content: [{ type: "text", text }], isError: true }],
        ]),
      };
    }
  }
  return { kind: "call", message: sanitized };
}

function enrichContentBlock(block: JsonValue): JsonValue {
  if (!isJsonRecord(block) || stringField(block, "type") !== "text") {
    return block;
  }
  const text = stringField(block, "text") ?? "";
  if (text.includes("local_")) {
    return block;
  }
  const missingId = SESSION_NOT_FOUND_PATTERN.exec(text)?.groups?.id;
  if (missingId === undefined || missingId.startsWith("local_")) {
    return block;
  }
  return { ...block, text: `${text} ${LOCAL_ID_HINT}` };
}

/** Adds `local_<uuid>` guidance when Desktop reports `Session <id> not found` for a non-`local_` id. */
function withDesktopToolReply(serverName: string, reply: JsonRecord): JsonRecord {
  if (!SESSION_SERVERS.has(agyCatalogNameOf(serverName))) {
    return reply;
  }
  const result = recordField(reply, "result");
  const content = result?.content;
  if (result === undefined || result.isError !== true || !Array.isArray(content)) {
    return reply;
  }
  const enriched = content.map(enrichContentBlock);
  return { ...reply, result: { ...result, content: enriched } };
}

export type { PreparedDesktopCall };
export {
  MAX_TOOL_USE_ID_LENGTH,
  prepareDesktopToolCall,
  TOOL_USE_ID_META_KEY,
  withApprovedToolUseId,
  withArguments,
  withDesktopToolReply,
};
