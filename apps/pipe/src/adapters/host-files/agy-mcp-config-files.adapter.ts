import { existsSync, readFileSync, realpathSync } from "node:fs";
import { parseJsonRecordLine, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { agyCatalogNameOf, ownMcpServersOf } from "../../acp/acp-mcp-status.policy.ts";
import type { McpTransport, OwnMcpServer } from "../../acp/acp-mcp-status.types.ts";
import { dirname, join, MCP_CONFIG_REL } from "./agy-folder.policy.ts";
import { writeAgyMcpConfigSync } from "./agy-mcp-folder-files.adapter.ts";
import { readPrivateRecordSync } from "./private-record.adapter.ts";

const CONFIG_REL_PATH = ".agents/mcp_config.json";
const MAX_CONFIG_BYTES = 1_048_576;
const MCP_URL_PREFIX = "/mcp/";

interface RegisteredMcpSource {
  readonly dir: string;
  readonly prefix?: string | undefined;
}

interface RegisteredMcpEntry {
  readonly name: string;
  readonly catalogKey: string;
  readonly transport: McpTransport;
  readonly isDisabled: boolean;
}

interface ToggleServerOptions {
  readonly bridgeUrlPrefix: string | undefined;
  readonly serverName: string;
  readonly isEnabled: boolean;
}

interface ReconnectServerOptions {
  readonly bridgeUrlPrefix: string | undefined;
  readonly serverName: string;
}

function readMcpServersMap(dir: string): JsonRecord | undefined {
  const file = readPrivateRecordSync(join(dir, CONFIG_REL_PATH), MAX_CONFIG_BYTES);
  if (file.kind !== "record") {
    return undefined;
  }
  return recordField(parseJsonRecordLine(file.text), "mcpServers");
}

function sdkNameFromUrl(url: string | undefined, bridgeUrlPrefix: string | undefined): string | undefined {
  if (url === undefined || bridgeUrlPrefix === undefined || !url.startsWith(`${bridgeUrlPrefix}/`)) {
    return undefined;
  }
  try {
    const parsed = new URL(url);
    if (!parsed.pathname.startsWith(MCP_URL_PREFIX)) {
      return undefined;
    }
    const decoded = decodeURIComponent(parsed.pathname.slice(MCP_URL_PREFIX.length));
    if (decoded.length > 0) {
      return decoded;
    }
  } catch (error: unknown) {
    if (!(error instanceof TypeError || error instanceof URIError)) {
      throw error;
    }
  }
  return undefined;
}

function externalTransportOf(entry: JsonRecord): McpTransport {
  const kind = stringField(entry, "type");
  if (kind === "sse" || kind === "http" || kind === "stdio") {
    return kind;
  }
  if (stringField(entry, "command") !== undefined) {
    return "stdio";
  }
  return "http";
}

function entryOfConfig(
  configKey: string,
  entry: JsonRecord,
  options: { readonly prefix: string | undefined; readonly bridgeUrlPrefix: string | undefined },
): RegisteredMcpEntry {
  const sdkName = sdkNameFromUrl(stringField(entry, "url"), options.bridgeUrlPrefix);
  let catalogKey = configKey;
  if (options.prefix !== undefined && options.prefix.length > 0) {
    catalogKey = `${options.prefix}_${configKey}`;
  }
  const isDisabled = entry.disabled === true;
  if (sdkName !== undefined) {
    return { name: sdkName, catalogKey, transport: "sdk", isDisabled };
  }
  return { name: configKey, catalogKey, transport: externalTransportOf(entry), isDisabled };
}

/** Reads every server currently registered in `sources` (`.agents/mcp_config.json` on disk). */
function readRegisteredServers(
  sources: readonly RegisteredMcpSource[],
  bridgeUrlPrefix: string | undefined,
): readonly RegisteredMcpEntry[] {
  const entries: RegisteredMcpEntry[] = [];
  for (const source of sources) {
    const servers = readMcpServersMap(source.dir);
    for (const [configKey, raw] of Object.entries(servers ?? {})) {
      const record = recordField({ entry: raw }, "entry");
      if (configKey.length > 0 && record !== undefined) {
        entries.push(entryOfConfig(configKey, record, { prefix: source.prefix, bridgeUrlPrefix }));
      }
    }
  }
  return entries;
}

function matchesRegisteredEntry(
  configKey: string,
  entry: JsonRecord,
  options: { readonly serverName: string; readonly bridgeUrlPrefix: string | undefined },
): boolean {
  const sdkName = sdkNameFromUrl(stringField(entry, "url"), options.bridgeUrlPrefix);
  if (sdkName !== undefined) {
    return sdkName === options.serverName || agyCatalogNameOf(sdkName) === options.serverName;
  }
  return configKey === options.serverName || configKey === agyCatalogNameOf(options.serverName);
}

function updatedEntryOf(record: JsonRecord, isEnabled: boolean): JsonRecord {
  const { disabled: _removed, ...rest } = record;
  if (isEnabled) {
    return rest;
  }
  return { ...rest, disabled: true };
}

function toggleInServers(
  servers: JsonRecord,
  options: ToggleServerOptions,
): Record<string, JsonRecord> | undefined {
  const updated: Record<string, JsonRecord> = {};
  let hasMatched = false;
  for (const [configKey, raw] of Object.entries(servers)) {
    const record = recordField({ entry: raw }, "entry");
    if (record !== undefined) {
      const isMatch = matchesRegisteredEntry(configKey, record, {
        serverName: options.serverName,
        bridgeUrlPrefix: options.bridgeUrlPrefix,
      });
      if (isMatch) {
        hasMatched = true;
        updated[configKey] = updatedEntryOf(record, options.isEnabled);
      } else {
        updated[configKey] = record;
      }
    }
  }
  if (!hasMatched) {
    return undefined;
  }
  return updated;
}

/** Sets or clears `disabled: true` on `serverName` inside `.agents/mcp_config.json`. */
function toggleRegisteredServer(
  sources: readonly RegisteredMcpSource[],
  options: ToggleServerOptions,
): boolean {
  for (const source of sources) {
    const servers = readMcpServersMap(source.dir);
    const updated = servers && toggleInServers(servers, options);
    if (updated !== undefined) {
      writeAgyMcpConfigSync(source.dir, JSON.stringify({ mcpServers: updated }));
      return true;
    }
  }
  return false;
}

function matchingConfigKeyIn(servers: JsonRecord, options: ReconnectServerOptions): string | undefined {
  for (const [configKey, raw] of Object.entries(servers)) {
    const record = recordField({ entry: raw }, "entry");
    if (
      record !== undefined &&
      matchesRegisteredEntry(configKey, record, {
        serverName: options.serverName,
        bridgeUrlPrefix: options.bridgeUrlPrefix,
      })
    ) {
      return configKey;
    }
  }
  return undefined;
}

/** Rewrites the `.agents/mcp_config.json` containing `serverName` and returns its catalog folder key. */
function reconnectRegisteredServer(
  sources: readonly RegisteredMcpSource[],
  options: ReconnectServerOptions,
): string | undefined {
  for (const source of sources) {
    const servers = readMcpServersMap(source.dir);
    if (servers !== undefined) {
      const configKey = matchingConfigKeyIn(servers, options);
      if (configKey !== undefined) {
        writeAgyMcpConfigSync(source.dir, JSON.stringify({ mcpServers: servers }));
        if (source.prefix !== undefined && source.prefix.length > 0) {
          return `${source.prefix}_${configKey}`;
        }
        return configKey;
      }
    }
  }
  return undefined;
}

/** Reads AGY's own user-scoped `config/mcp_config.json` beside `profileDir`, if present. */
function readOwnUserMcpServers(profileDir: string): readonly OwnMcpServer[] {
  if (profileDir.length === 0) {
    return [];
  }
  const path = join(dirname(profileDir), MCP_CONFIG_REL);
  try {
    if (!existsSync(path) || realpathSync(path) !== path) {
      return [];
    }
    return ownMcpServersOf(parseJsonRecordLine(readFileSync(path, "utf8")));
  } catch (error: unknown) {
    if (!(error instanceof Error)) {
      throw error;
    }
    return [];
  }
}

export type { RegisteredMcpEntry, RegisteredMcpSource };
export { readOwnUserMcpServers, readRegisteredServers, reconnectRegisteredServer, toggleRegisteredServer };
