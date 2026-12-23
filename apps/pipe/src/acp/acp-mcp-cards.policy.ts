import type { JsonRecord, ToolCard } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { agyCatalogNameOf, ownRowsOf } from "./acp-mcp-status.policy.ts";
import type { AppliedMcpServer, OwnMcpServer } from "./acp-mcp-status.types.ts";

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
  return {
    name: `mcp__${direct.serverInName}__${direct.tool}`,
    input: Object.fromEntries(Object.entries(raw).filter(([key]) => key !== AGY_TOOL_SUMMARY)),
    title: stringField(raw, AGY_TOOL_SUMMARY) ?? `${direct.server}/${direct.tool}`,
    trackedTask: undefined,
    // The title's best match is not proof of ownership. Resolve the actual wire name against all registrations.
    mcpServerName: direct.serverInName,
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
  let label = title;
  if (label.length === 0) {
    label = `${serverName}/${toolName}`;
  }
  return {
    name: `mcp__${agyCatalogNameOf(serverName)}__${toolName}`,
    input: mcpArgumentsOf(raw),
    title: label,
    trackedTask: undefined,
    mcpServerName: serverName,
  };
}

interface CanUseToolMcpMetadata {
  readonly mcpServer?: { readonly name: string; readonly source: "sdk" | "dynamic" | "user" };
  readonly isServerPolicyAskOnly?: boolean;
  readonly askOnlyFalseCause?: "other";
}

interface PermissionContext {
  readonly appliedMcp: readonly AppliedMcpServer[];
  readonly ownMcpServers: readonly OwnMcpServer[];
  readonly permissionMode: string;
}

/** Use the original name where possible. A rewritten name shared by two servers proves no ownership. */
function permissionServerOf(name: string, context: PermissionContext): CanUseToolMcpMetadata["mcpServer"] {
  const servers = [...context.appliedMcp, ...ownRowsOf(context.appliedMcp, context.ownMcpServers)];
  let found = servers.find((server) => server.name === name);
  if (found === undefined) {
    const matches = servers.filter((server) => agyCatalogNameOf(server.name) === name);
    if (matches.length === 1) {
      [found] = matches;
    }
  }
  if (found === undefined || found.status === "disabled") {
    return undefined;
  }
  if (found.scope === "user") {
    return { name: found.name, source: "user" };
  }
  if (found.scope !== "dynamic") {
    return undefined;
  }
  if (found.transport === "sdk") {
    return { name: found.name, source: "sdk" };
  }
  return { name: found.name, source: "dynamic" };
}

/** Only a question the bridge raises solely for Desktop can be policy-only. The driver does not say why it asked. */
function canUseToolMcpMetadataOf(
  serverName: string | undefined,
  context: PermissionContext,
  origin: "driver" | "desktop" = "driver",
): CanUseToolMcpMetadata {
  if (serverName === undefined) {
    return {};
  }
  const mcpServer = permissionServerOf(serverName, context);
  if (mcpServer === undefined) {
    return {};
  }
  if (mcpServer.source !== "sdk") {
    return { mcpServer };
  }
  if (origin === "desktop" && context.permissionMode !== "plan") {
    return { mcpServer, isServerPolicyAskOnly: true };
  }
  return { mcpServer, isServerPolicyAskOnly: false, askOnlyFalseCause: "other" };
}

export type { CanUseToolMcpMetadata };
export { canUseToolMcpMetadataOf, DIRECT_MCP_PREFIX, directMcpCardOf, mcpToolCardOf, unmatchedMcpCardOf };
