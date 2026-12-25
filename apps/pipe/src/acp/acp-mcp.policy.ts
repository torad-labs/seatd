import type {
  AcpMcpServer,
  JsonRecord,
  NameValuePair,
  ParsedMcpServers,
  RequestedMcpServers,
  SdkMcpManifest,
} from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { EXTERNAL_ROUTE_PARAM, type ExternalHttpRoutes } from "./acp-mcp-external.policy.ts";
import { EMPTY_SHARE, shareOfServer } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type { OwnMcpServer } from "./acp-mcp-status.types.ts";

// External config becomes `agy`'s registrations; environment values and headers are never logged.
function pairsFromRecord(record: JsonRecord | undefined): readonly NameValuePair[] {
  if (record === undefined) {
    return [];
  }
  const pairs: NameValuePair[] = [];
  for (const [name, value] of Object.entries(record)) {
    if (typeof value === "string") {
      pairs.push({ name, value });
    }
  }
  return pairs;
}

function stringListOf(record: JsonRecord, key: string): readonly string[] {
  const out: string[] = [];
  for (const entry of arrayField(record, key)) {
    if (typeof entry === "string") {
      out.push(entry);
    }
  }
  return out;
}

/** The server `spec` describes, or why it describes none. The reason repeats nothing of `spec`: it can hold tokens. */
function parseExternalServer(name: string, spec: JsonRecord): AcpMcpServer | string {
  const kind = stringField(spec, "type");
  if (kind === "http" || kind === "sse") {
    const url = stringField(spec, "url");
    if (url === undefined || url.length === 0) {
      return `Invalid MCP server config: "url" must be a non-empty string for type "${kind}"`;
    }
    return { name, type: kind, url, headers: pairsFromRecord(recordField(spec, "headers")) };
  }
  if (kind === undefined || kind === "stdio") {
    const command = stringField(spec, "command");
    if (command === undefined || command.length === 0) {
      return 'Invalid MCP server config: "command" must be a non-empty string for type "stdio"';
    }
    return {
      name,
      command,
      args: stringListOf(spec, "args"),
      env: pairsFromRecord(recordField(spec, "env")),
    };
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

function parseInlineMcpConfig(raw: string): RequestedMcpServers {
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) {
    return parseDesktopMcpServers(undefined);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error: unknown) {
    if (error instanceof SyntaxError) {
      return parseDesktopMcpServers(undefined);
    }
    throw error;
  }
  if (!isJsonRecord(parsed)) {
    return parseDesktopMcpServers(undefined);
  }
  return parseDesktopMcpServers(recordField(parsed, "mcpServers") ?? recordField(parsed, "servers"));
}

/** What is logged once, at launch, of the `--mcp-config` entries that are no server. */
function leftOutLaunchServerLines(mcpConfigs: readonly string[] | undefined): readonly string[] {
  return (mcpConfigs ?? []).flatMap((configText) =>
    leftOutServerLines("--mcp-config", parseInlineMcpConfig(configText)),
  );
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
    for (const server of parseInlineMcpConfig(configText).external) {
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
