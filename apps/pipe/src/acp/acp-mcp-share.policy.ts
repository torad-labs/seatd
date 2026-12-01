import type { JsonRecord, JsonValue } from "./acp.types.ts";
import { arrayField, isJsonRecord, numberField, recordField, stringField } from "./acp-json.policy.ts";
import type { McpShare, ServerShare } from "./acp-mcp-share.types.ts";
import defaults from "./agy-mcp-share.json" with { type: "json" };

/*
 * The share of `agy`'s tool budget each MCP server gets, as data (36-agy-capability-map.md section 2). `agy` declares
 * every MCP tool to the model up front and holds all of them, with skills and subagents, to one internal token budget
 * no setting changes; past it, it switches tools off largest first and refuses their calls. A server's `eager` tools
 * are declared as themselves, each held to `toolBytes`; the rest of a bridged server are reached through its one
 * small `dispatcher` tool, so nothing is dropped. `off` keeps a server from `agy` altogether, said in its guide. The
 * built-in share is `agy-mcp-share.json`; a file named by `--acp-mcp-share` overrides it field by field, server by
 * server, and an unknown key is reported and ignored.
 */

const ALL_TOOLS = "*";
const MIN_TOOL_BYTES = 120;
const MAX_UNLISTED_EAGER_TOOLS = 12;
const NON_CATALOG_CHAR = /[^A-Za-z0-9_-]/gu;
const SHARE_KEYS = new Set(["dispatcher", "toolBytes", "servers"]);
const SERVER_KEYS = new Set(["eager", "off", "toolBytes", "guide", "bridgeHttp"]);

interface ParsedShare {
  readonly share: McpShare;
  readonly warnings: readonly string[];
}

function eagerOf(value: JsonValue | undefined): ServerShare["eager"] | undefined {
  if (value === ALL_TOOLS) {
    return ALL_TOOLS;
  }
  if (!Array.isArray(value)) {
    return undefined;
  }
  return value.filter((entry): entry is string => typeof entry === "string" && entry.length > 0);
}

function toolBytesOf(record: JsonRecord, at: string, warnings: string[]): number | undefined {
  const bytes = numberField(record, "toolBytes");
  if (bytes === undefined) {
    return undefined;
  }
  if (bytes < MIN_TOOL_BYTES) {
    warnings.push(`${at}toolBytes ${bytes} is under ${MIN_TOOL_BYTES} and is ignored`);
    return undefined;
  }
  return Math.floor(bytes);
}

function unknownKeys(record: JsonRecord, known: ReadonlySet<string>, at: string): readonly string[] {
  return Object.keys(record)
    .filter((key) => !known.has(key))
    .map((key) => `unknown key ${at}${key} is ignored`);
}

function serverShareOf(name: string, record: JsonRecord, warnings: string[]): Partial<ServerShare> {
  const at = `servers.${name}.`;
  warnings.push(...unknownKeys(record, SERVER_KEYS, at));
  const entries: [keyof ServerShare, ServerShare[keyof ServerShare]][] = [];
  const eager = eagerOf(record.eager);
  if (eager !== undefined) {
    entries.push(["eager", eager]);
  } else if (record.eager !== undefined) {
    warnings.push(`${at}eager must be "*" or a list of tool names`);
  }
  if (typeof record.off === "boolean") {
    entries.push(["isOff", record.off]);
  }
  if (typeof record.bridgeHttp === "boolean") {
    entries.push(["isHttpBridged", record.bridgeHttp]);
  }
  const toolBytes = toolBytesOf(record, at, warnings);
  if (toolBytes !== undefined) {
    entries.push(["toolBytes", toolBytes]);
  }
  const guide = stringField(record, "guide");
  if (guide !== undefined) {
    entries.push(["guide", guide]);
  }
  return Object.fromEntries(entries);
}

/** Lays `override` over `base` field by field; a server either names keeps the fields the other leaves out. */
function shareOver(base: McpShare, override: JsonRecord, warnings: string[]): McpShare {
  warnings.push(...unknownKeys(override, SHARE_KEYS, ""));
  const servers = new Map(base.servers);
  const rawServers = recordField(override, "servers") ?? {};
  for (const [name, entry] of Object.entries(rawServers)) {
    if (isJsonRecord(entry)) {
      servers.set(name, { ...servers.get(name), ...serverShareOf(name, entry, warnings) });
    } else {
      warnings.push(`servers.${name} must be an object`);
    }
  }
  let { dispatcher } = base;
  const named = stringField(override, "dispatcher") ?? "";
  if (named.length > 0) {
    dispatcher = named;
  }
  return {
    dispatcher,
    toolBytes: toolBytesOf(override, "", warnings) ?? base.toolBytes,
    servers,
  };
}

const EMPTY_SHARE: McpShare = { dispatcher: "call_tool", toolBytes: 380, servers: new Map() };

/** The built-in share, `agy-mcp-share.json`. */
const BUILT_IN_SHARE: McpShare = shareOver(EMPTY_SHARE, defaults, []);

/** The built-in share with `text`, a share file's contents, laid over it; a file that is not JSON changes nothing. */
function parseMcpShare(text: string | undefined): ParsedShare {
  if (text === undefined) {
    return { share: BUILT_IN_SHARE, warnings: [] };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return {
      share: BUILT_IN_SHARE,
      warnings: ["the MCP share file is not JSON; the built-in share is used"],
    };
  }
  if (!isJsonRecord(parsed)) {
    return {
      share: BUILT_IN_SHARE,
      warnings: ["the MCP share file is not an object; the built-in share is used"],
    };
  }
  const warnings: string[] = [];
  return { share: shareOver(BUILT_IN_SHARE, parsed, warnings), warnings };
}

/** What `serverName` gets; matches exact or catalog-normalized names, folding servers without explicit `eager` above 12 tools. */
function shareOfServer(share: McpShare, serverName: string, toolCount?: number): ServerShare {
  const named = share.servers.get(serverName) ?? share.servers.get(serverName.replace(NON_CATALOG_CHAR, "_"));
  let defaultEager: ServerShare["eager"] = ALL_TOOLS;
  if (toolCount !== undefined && toolCount > MAX_UNLISTED_EAGER_TOOLS) {
    defaultEager = [];
  }
  return {
    eager: defaultEager,
    isOff: false,
    toolBytes: share.toolBytes,
    guide: undefined,
    ...named,
  };
}

/** Whether `toolName` is declared to `agy` as itself rather than reached through the server's dispatcher. */
function isEagerTool(server: ServerShare, toolName: string): boolean {
  return server.eager === ALL_TOOLS || server.eager.includes(toolName);
}

/** The names of a `tools/list` result's tools, in order. */
function toolNamesOf(toolsListResult: JsonRecord | undefined): readonly string[] {
  const names: string[] = [];
  for (const entry of arrayField(toolsListResult, "tools")) {
    if (isJsonRecord(entry)) {
      const name = stringField(entry, "name");
      if (name !== undefined && name.length > 0) {
        names.push(name);
      }
    }
  }
  return names;
}

export type { ParsedShare };
export { BUILT_IN_SHARE, isEagerTool, parseMcpShare, shareOfServer, toolNamesOf };
