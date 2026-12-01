import { isHostSession } from "@seatd/protocol/host-session";
import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";

/*
 * Desktop MCP schema and call refinements for `agy` (`acp-mcp-bridge.adapter.ts`):
 * 1. Marks `scope` as required on `ccd_turn.update_plan` so `agy` validates `scope` up front instead of sending `{}` or
 *    omitting `scope` on `items` updates, while stripping `scope` on `advance`/`done`/`start`-only forwards where
 *    Desktop expects `scope` omitted.
 * 2. Explains that Claude Desktop session ids look like `local_<uuid>` whenever a bare conversation UUID, `seat_<n>`
 *    seat id, or other non-`local_` id is passed to Desktop session tools (`ccd_session_mgmt`, `ccd_sidebar`,
 *    `ccd_window`).
 * 3. Points the two session model tools to canonical IDs in the server's instructions.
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
const UPDATE_PLAN_SCOPES: readonly string[] = ["first_task", "continuation", "new_task"];

type PreparedDesktopCall =
  | { readonly kind: "call"; readonly message: JsonRecord }
  | { readonly kind: "refused"; readonly reply: JsonRecord };

function withRequiredScope(tool: JsonRecord): JsonRecord {
  if (stringField(tool, "name") !== "update_plan") {
    return tool;
  }
  const inputSchema = recordField(tool, "inputSchema");
  if (inputSchema === undefined) {
    return tool;
  }
  const existingRequired = arrayField(inputSchema, "required").filter(
    (entry): entry is string => typeof entry === "string",
  );
  let required = existingRequired;
  if (!existingRequired.includes("scope")) {
    required = ["scope", ...existingRequired];
  }
  const properties = recordField(inputSchema, "properties");
  if (properties === undefined || properties.scope === undefined) {
    return {
      ...tool,
      inputSchema: {
        ...inputSchema,
        required,
        properties: {
          scope: { type: "string", enum: [...UPDATE_PLAN_SCOPES] },
          ...(properties ?? {}),
        },
      },
    };
  }
  return { ...tool, inputSchema: { ...inputSchema, required } };
}

const MODEL_TOOL_OF_SERVER: ReadonlyMap<string, string> = new Map([
  ["ccd_session", "start_session"],
  ["ccd_session_mgmt", "set_session_model"],
]);

function withModelIdPointer(tool: JsonRecord, name: string): JsonRecord {
  if (tool.name !== name) {
    return tool;
  }
  const original = stringField(tool, "description")?.trim() ?? "";
  let description = "Model IDs: instructions.md";
  if (original.length > 0) {
    // A sentence break here would make compaction discard the tool's original purpose.
    description = `${description}; ${original}`;
  }
  return { ...tool, description };
}

/** Normalizes Desktop `tools/list` definitions before schema compaction and `instructions.md` generation. */
function withDesktopToolSchemas(
  serverName: string,
  toolsListResult: JsonRecord | undefined,
): JsonRecord | undefined {
  const catalogName = agyCatalogNameOf(serverName);
  const modelTool = MODEL_TOOL_OF_SERVER.get(catalogName);
  if (toolsListResult === undefined || (catalogName !== "ccd_turn" && modelTool === undefined)) {
    return toolsListResult;
  }
  const rawTools = toolsListResult.tools;
  if (!Array.isArray(rawTools)) {
    return toolsListResult;
  }
  const tools: JsonValue[] = [];
  for (const entry of rawTools) {
    if (!isJsonRecord(entry)) {
      tools.push(entry);
    } else if (modelTool === undefined) {
      tools.push(withRequiredScope(entry));
    } else {
      tools.push(withModelIdPointer(entry, modelTool));
    }
  }
  return { ...toolsListResult, tools };
}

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

/** Validates and normalizes an outbound `tools/call` to a Desktop SDK server. */
function prepareDesktopToolCall(
  serverName: string,
  message: JsonRecord,
  hostSessionId?: string,
): PreparedDesktopCall {
  if (stringField(message, "method") !== "tools/call") {
    return { kind: "call", message };
  }
  const params = recordField(message, "params");
  const args = recordField(params, "arguments");
  if (params === undefined || args === undefined) {
    return { kind: "call", message };
  }
  const serverKey = agyCatalogNameOf(serverName);
  if (serverKey === "ccd_turn" && stringField(params, "name") === "update_plan") {
    return { kind: "call", message: stripStepOnlyScope(message, params, args) };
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
        ...message,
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
          ["id", message.id],
          ["result", { content: [{ type: "text", text }], isError: true }],
        ]),
      };
    }
  }
  return { kind: "call", message };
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
export { prepareDesktopToolCall, withDesktopToolReply, withDesktopToolSchemas };
