import type {
  AcpMcpServer,
  JsonRecord,
  NameValuePair,
  ParsedMcpServers,
  RequestedMcpServers,
  SdkMcpManifest,
} from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
} from "./acp-json.policy.ts";
import { EXTERNAL_ROUTE_PARAM, type ExternalHttpRoutes } from "./acp-mcp-external.policy.ts";
import { EMPTY_SHARE, shareOfServer } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";

// External config becomes `agy`'s registrations; environment values and headers are never logged.

/** The names and texts in `spec`'s map `key`, none when it has no such map or null; undefined when it holds anything else. */
function pairsOf(spec: JsonRecord, key: string): readonly NameValuePair[] | undefined {
  if (spec[key] === undefined || spec[key] === null) {
    return [];
  }
  const record = recordField(spec, key);
  if (record === undefined) {
    return undefined;
  }
  const pairs: NameValuePair[] = [];
  for (const [name, value] of Object.entries(record)) {
    if (typeof value !== "string") {
      return undefined;
    }
    pairs.push({ name, value });
  }
  return pairs;
}

/** The texts in `spec`'s list `key`, none when it has no such list or null; undefined when it holds anything else. */
function textsOf(spec: JsonRecord, key: string): readonly string[] | undefined {
  if (spec[key] !== undefined && spec[key] !== null && !Array.isArray(spec[key])) {
    return undefined;
  }
  const texts: string[] = [];
  for (const entry of arrayField(spec, key)) {
    if (typeof entry !== "string") {
      return undefined;
    }
    texts.push(entry);
  }
  return texts;
}

function parseRemoteServer(name: string, type: "http" | "sse", spec: JsonRecord): AcpMcpServer | string {
  const url = stringField(spec, "url");
  if (url === undefined || url.length === 0) {
    return `Invalid MCP server config: "url" must be a non-empty string for type "${type}"`;
  }
  const headers = pairsOf(spec, "headers");
  if (headers === undefined) {
    return 'Invalid MCP server config: "headers" must be an object of strings';
  }
  return { name, type, url, headers };
}

function parseStdioServer(name: string, spec: JsonRecord): AcpMcpServer | string {
  const command = stringField(spec, "command");
  if (command === undefined || command.length === 0) {
    return 'Invalid MCP server config: "command" must be a non-empty string for type "stdio"';
  }
  const args = textsOf(spec, "args");
  if (args === undefined) {
    return 'Invalid MCP server config: "args" must be an array of strings';
  }
  const env = pairsOf(spec, "env");
  if (env === undefined) {
    return 'Invalid MCP server config: "env" must be an object of strings';
  }
  return { name, command, args, env };
}

/** The server `spec` describes, or why it describes none. The reason repeats nothing of `spec`: it can hold tokens. */
function parseExternalServer(name: string, spec: JsonRecord): AcpMcpServer | string {
  const kind = stringField(spec, "type");
  if (kind === "http" || kind === "sse") {
    return parseRemoteServer(name, kind, spec);
  }
  if (kind === undefined || kind === "stdio") {
    return parseStdioServer(name, spec);
  }
  return 'Invalid MCP server config: "type" must be "stdio", "http", "sse" or "sdk"';
}

function parseManifests(rawManifests: JsonRecord | undefined): ReadonlyMap<string, SdkMcpManifest> {
  const manifests = new Map<string, SdkMcpManifest>();
  if (rawManifests === undefined) {
    return manifests;
  }
  for (const [name, entry] of Object.entries(rawManifests)) {
    if (name.length > 0 && isJsonRecord(entry)) {
      const initializeResult = recordField(entry, "initializeResult");
      const toolsListResult = recordField(entry, "toolsListResult");
      if (initializeResult !== undefined || toolsListResult !== undefined) {
        manifests.set(name, { initializeResult, toolsListResult });
      }
    }
  }
  return manifests;
}

/**
 * Reads a `mcpServers`/`servers` object map, separating external servers, `{ type: "sdk" }` entries and the entries
 * that are no server, each with why.
 */
function parseDesktopMcpServers(rawServers: JsonRecord | undefined): RequestedMcpServers {
  const external: AcpMcpServer[] = [];
  const sdkNames: string[] = [];
  const allNames: string[] = [];
  const errors: [name: string, reason: string][] = [];
  for (const [name, entry] of Object.entries(rawServers ?? {})) {
    if (name.length === 0) {
      errors.push([name, "Invalid MCP server config: the server has no name"]);
    } else if (!isJsonRecord(entry)) {
      errors.push([name, "Invalid MCP server config: it must be an object"]);
    } else if (stringField(entry, "type") === "sdk") {
      sdkNames.push(name);
      allNames.push(name);
    } else {
      const parsed = parseExternalServer(name, entry);
      if (typeof parsed === "string") {
        errors.push([name, parsed]);
      } else {
        external.push(parsed);
        allNames.push(name);
      }
    }
  }
  return { external, sdkNames, allNames, manifests: new Map(), errors: Object.fromEntries(errors) };
}

/**
 * Reads an `initialize` or `mcp_set_servers` control request, combining external `mcpServers`/`servers`,
 * top-level `sdkMcpServers` string arrays, and pre-captured `sdkMcpServerManifests`.
 */
function parseInitializeMcpRequest(request: JsonRecord): RequestedMcpServers {
  const base = parseDesktopMcpServers(recordField(request, "mcpServers") ?? recordField(request, "servers"));
  const sdkSet = new Set<string>(base.sdkNames);
  const allNames = [...base.allNames];
  const allSet = new Set<string>(base.allNames);
  for (const entry of arrayField(request, "sdkMcpServers")) {
    if (typeof entry === "string" && entry.length > 0) {
      sdkSet.add(entry);
      if (!allSet.has(entry)) {
        allSet.add(entry);
        allNames.push(entry);
      }
    }
  }
  return {
    external: base.external,
    sdkNames: [...sdkSet],
    allNames,
    manifests: parseManifests(recordField(request, "sdkMcpServerManifests")),
    errors: base.errors,
  };
}

/** What is logged of the entries `source` gave that are no server: each by its name with why, nothing it holds. */
function leftOutServerLines(source: string, { errors }: RequestedMcpServers): readonly string[] {
  return Object.entries(errors).map(
    ([name, reason]) => `seatd-pipe: left out ${source}'s MCP server "${name}": ${reason}`,
  );
}

/** The servers of one `--mcp-config` value; undefined when it is no JSON object. */
function parseInlineMcpConfig(raw: string): RequestedMcpServers | undefined {
  const config = parseJsonRecordLine(raw);
  if (config === undefined) {
    return undefined;
  }
  return parseDesktopMcpServers(recordField(config, "mcpServers") ?? recordField(config, "servers"));
}

/** What is logged once, at launch, of each `--mcp-config` that cannot be read and of the entries that are no server. */
function leftOutLaunchServerLines(mcpConfigs: readonly string[] | undefined): readonly string[] {
  return (mcpConfigs ?? []).flatMap((configText) => {
    const config = parseInlineMcpConfig(configText);
    if (config === undefined) {
      return ["seatd-pipe: left out a --mcp-config that is neither a JSON object nor an absolute path"];
    }
    return leftOutServerLines("--mcp-config", config);
  });
}

/** Merges inline `--mcp-config` JSON entries (`splice-peers`, etc.) unless already in Desktop `initialize` or `own`. */
function withLaunchMcpConfigs(
  parsed: ParsedMcpServers,
  mcpConfigs: readonly string[] | undefined,
  ownMcpServers?: readonly OwnMcpServer[],
): ParsedMcpServers {
  if (mcpConfigs === undefined || mcpConfigs.length === 0) {
    return parsed;
  }
  const existing = new Set<string>(parsed.allNames);
  for (const own of ownMcpServers ?? []) {
    existing.add(own.name);
  }
  const added: AcpMcpServer[] = [];
  for (const configText of mcpConfigs) {
    for (const server of parseInlineMcpConfig(configText)?.external ?? []) {
      if (!existing.has(server.name)) {
        existing.add(server.name);
        added.push(server);
      }
    }
  }
  if (added.length === 0) {
    return parsed;
  }
  return {
    ...parsed,
    external: [...parsed.external, ...added],
    allNames: [...parsed.allNames, ...added.map((server) => server.name)],
  };
}

/** Server names whose direct `mcp_<server>_<tool>` calls map to Claude's `mcp__<server>__<tool>` cards. */
function sessionCardServerNamesOf(
  parsed: ParsedMcpServers,
  ownMcpServers?: readonly OwnMcpServer[],
): readonly string[] {
  const names = [...parsed.allNames];
  const seen = new Set<string>(names);
  for (const own of ownMcpServers ?? []) {
    if (!(own.isDisabled || seen.has(own.name))) {
      seen.add(own.name);
      names.push(own.name);
    }
  }
  return names;
}

/** The servers Desktop configured that `share` keeps from `agy`, in Desktop's order. */
function offServerNamesOf(parsed: ParsedMcpServers, share: McpShare | undefined): readonly string[] {
  return parsed.allNames.filter((name) => shareOfServer(share ?? EMPTY_SHARE, name).isOff);
}

interface LoopbackAddress {
  readonly urlPrefix: string;
  readonly token: string;
}

function loopbackRegistration(name: string, bridge: LoopbackAddress, routeId?: string): AcpMcpServer {
  const url = new URL(`${bridge.urlPrefix}/${encodeURIComponent(name)}`);
  if (routeId !== undefined) {
    url.searchParams.set(EXTERNAL_ROUTE_PARAM, routeId);
  }
  return {
    name,
    type: "http",
    url: url.href,
    headers: [{ name: "Authorization", value: `Bearer ${bridge.token}` }],
  };
}

function agyMcpServersOf(
  parsed: ParsedMcpServers,
  bridge: LoopbackAddress | undefined,
  share?: McpShare,
  externalTargets?: ExternalHttpRoutes,
): readonly AcpMcpServer[] {
  const off = new Set(offServerNamesOf(parsed, share));
  const external = parsed.external
    .filter(({ name }) => !off.has(name))
    .flatMap((server) => {
      const binding = externalTargets?.get(server.name);
      if (binding !== undefined && bridge !== undefined) {
        return [loopbackRegistration(server.name, bridge, binding.id)];
      }
      if ("type" in server && shareOfServer(share ?? EMPTY_SHARE, server.name).isHttpBridged === true) {
        return [];
      }
      return [server];
    });
  if (bridge === undefined) {
    return external;
  }
  const sdk = parsed.sdkNames
    .filter((name) => !off.has(name))
    .map((name) => loopbackRegistration(name, bridge));
  return [...external, ...sdk];
}

export {
  agyMcpServersOf,
  leftOutLaunchServerLines,
  leftOutServerLines,
  offServerNamesOf,
  parseDesktopMcpServers,
  parseInitializeMcpRequest,
  sessionCardServerNamesOf,
  withLaunchMcpConfigs,
};
