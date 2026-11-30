import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { agyCatalogNameOf } from "./acp-mcp-status.policy.ts";

/*
 * MCP calls as Claude Desktop's `mcp__<server>__<tool>` tool cards (`acp-tool-cards.policy.ts`), the name Desktop's
 * facade recognizes: `agy`'s generic `call_mcp_tool` (rawInput `ServerName`, `ToolName`, `Arguments`), and a tool
 * `agy` declared from an MCP server and called directly as `mcp_<server>_<tool>`, whose server is told apart from its
 * tool by known server names, since both may hold underscores; one no known server explains is left as `agy` wrote it.
 * The live session, subagent progress and the `--sync-agy` mirror all draw such a call here, each with the server
 * names it knows.
 */

const DIRECT_MCP_PREFIX = "mcp_";
/** The one-line summary `agy` adds to a direct MCP call's arguments; it is not the tool's own. */
const AGY_TOOL_SUMMARY = "toolSummary";

/** `Arguments` as an object, whether `agy` sent the object or a JSON string of it. */
function mcpArgumentsOf(raw: JsonRecord): JsonRecord {
  const value = raw.Arguments;
  if (typeof value === "string") {
    try {
      const parsed: unknown = JSON.parse(value);
      if (isJsonRecord(parsed)) {
        return parsed;
      }
    } catch (error: unknown) {
      if (error instanceof SyntaxError) {
        return {};
      }
      throw error;
    }
  }
  return recordField(raw, "Arguments") ?? {};
}

/** A direct call's server, as known and as `agy` and Claude Code write it in a tool's name, and its tool. */
interface DirectMcpName {
  readonly server: string;
  /** `Claude Browser` is `Claude_Browser`, as `agy` names its catalog folder; `team-memory` stays as it is. */
  readonly serverInName: string;
  readonly tool: string;
}

/** Whether `candidate` names the call better than `found`: a longer server, or one already named as `agy` writes it. */
function isBetterMatch(candidate: DirectMcpName, found: DirectMcpName | undefined): boolean {
  if (found === undefined || candidate.serverInName.length > found.serverInName.length) {
    return true;
  }
  const isSameServer = candidate.serverInName === found.serverInName;
  return isSameServer && candidate.server === candidate.serverInName && found.server !== found.serverInName;
}

/**
 * The server among `serverNames` that `name` (`mcp_<server>_<tool>`) calls: the longest when several fit, and of two
 * that `agy` writes alike (`Claude Browser` and `Claude_Browser`), the one already named so.
 */
function directMcpNameOf(name: string, serverNames: readonly string[]): DirectMcpName | undefined {
  let found: DirectMcpName | undefined;
  for (const server of serverNames) {
    const serverInName = agyCatalogNameOf(server);
    const prefix = `${DIRECT_MCP_PREFIX}${serverInName}_`;
    const candidate = { server, serverInName, tool: name.slice(prefix.length) };
    if (name.startsWith(prefix) && name.length > prefix.length && isBetterMatch(candidate, found)) {
      found = candidate;
    }
  }
  return found;
}

/**
 * A call named as `agy` names a direct MCP call that no known server explains: it keeps `agy`'s name and arguments,
 * since its arguments are a tool's own, which no heuristic for `agy`'s built-in tools may read.
 */
function unmatchedMcpCardOf(call: JsonRecord, raw: JsonRecord, title: string): ToolCard | undefined {
  const name = stringField(call, "name") ?? "";
  if (!name.startsWith(DIRECT_MCP_PREFIX)) {
    return undefined;
  }
  return { name, input: raw, title, trackedTask: undefined };
}

const DISPATCHER_NAME = "call_tool";

function dispatchedArgumentsOf(input: JsonRecord): JsonRecord | undefined {
  const rawArgs = input.arguments;
  if (isJsonRecord(rawArgs)) {
    return rawArgs;
  }
  if (typeof rawArgs === "string") {
    try {
      const parsed: unknown = JSON.parse(rawArgs);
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
  if (rawArgs !== undefined) {
    return undefined;
  }
  return Object.fromEntries(
    Object.entries(input).filter(([key, value]) => key !== "tool" && value !== undefined),
  );
}

function unwrapDispatchedCall(
  toolName: string,
  input: JsonRecord,
): { readonly tool: string; readonly input: JsonRecord } {
  if (toolName !== DISPATCHER_NAME) {
    return { tool: toolName, input };
  }
  const innerTool = stringField(input, "tool")?.trim() ?? "";
  if (innerTool.length === 0 || innerTool === DISPATCHER_NAME) {
    return { tool: toolName, input };
  }
  const innerInput = dispatchedArgumentsOf(input);
  if (innerInput === undefined) {
    return { tool: toolName, input };
  }
  return { tool: innerTool, input: innerInput };
}

/** A tool `agy` declared from an MCP server and called directly, as the `mcp__<server>__<tool>` card Claude draws. */
function directMcpCardOf(
  call: JsonRecord,
  raw: JsonRecord,
  serverNames: readonly string[],
): ToolCard | undefined {
  const direct = directMcpNameOf(stringField(call, "name") ?? "", serverNames);
  if (direct === undefined) {
    return undefined;
  }
  const stripped = Object.fromEntries(Object.entries(raw).filter(([key]) => key !== AGY_TOOL_SUMMARY));
  const unwrapped = unwrapDispatchedCall(direct.tool, stripped);
  return {
    name: `mcp__${direct.serverInName}__${unwrapped.tool}`,
    input: unwrapped.input,
    title: stringField(raw, AGY_TOOL_SUMMARY) ?? `${direct.server}/${unwrapped.tool}`,
    trackedTask: undefined,
  };
}

function mcpToolCardOf(call: JsonRecord, raw: JsonRecord, title: string): ToolCard | undefined {
  const serverName = stringField(raw, "ServerName");
  const toolName = stringField(raw, "ToolName");
  const isMcp =
    serverName !== undefined && serverName.length > 0 && toolName !== undefined && toolName.length > 0;
  if (!isMcp && stringField(call, "name") !== "call_mcp_tool") {
    return undefined;
  }
  if (!isMcp) {
    return undefined;
  }
  const unwrapped = unwrapDispatchedCall(toolName, mcpArgumentsOf(raw));
  let label = title;
  if (label.length === 0) {
    label = `${serverName}/${unwrapped.tool}`;
  }
  return {
    name: `mcp__${agyCatalogNameOf(serverName)}__${unwrapped.tool}`,
    input: unwrapped.input,
    title: label,
    trackedTask: undefined,
  };
}

export { directMcpCardOf, mcpToolCardOf, unmatchedMcpCardOf };
