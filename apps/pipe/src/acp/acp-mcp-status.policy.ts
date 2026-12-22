import type { JsonRecord, ParsedMcpServers, SdkMcpManifest } from "./acp.types.ts";
import type { AgyCatalogServer } from "./acp-context.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { EMPTY_SHARE, shareOfServer } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";
import type {
  AppliedMcpServer,
  McpServerStatus,
  McpToolSummary,
  McpTransport,
  McpWatch,
  OwnMcpServer,
} from "./acp-mcp-status.types.ts";

/*
 * The rows of Desktop's Connectors for a session on `agy`, in Claude Code's `mcp_status` shape: Desktop's servers
 * (`scope: "dynamic"`) and `agy`'s own (`scope: "user"`), each with its transport, its tools and a status read back
 * from `agy`'s catalog. `agy` writes a server's catalog folder as it connects it (agy 1.5.15, probed November 24,
 * 2026): `session/new`, and `session/resume` in a new process, answer only once every server they were given
 * connected or failed; a `session/resume` in the same process answers at once and connects a server it adds later;
 * `agy`'s own servers connect from the process's start, some after `session/new` has answered. The catalog is one
 * folder for every `agy` on the machine, so a folder written after a request may be another session's: a server this
 * bridge relays is read back from what this session's `agy` asked of it instead, its `tools/list` on the loopback.
 * Only a server the bridge cannot see (an external one Desktop hands over, or `agy`'s own) is read from the catalog,
 * and another session's `agy` connecting the same server can make it read as connected.
 */

/** How long a server `agy` connects without being waited for may take: the slowest seen took 1.5 s. */
const UNWAITED_CONNECT_GRACE_MS = 15_000;
const NOT_CONNECTED = "agy did not connect this server";
/** Every character `agy` 1.5.15 keeps in a catalog folder's name; each other one, astral or not, becomes `_`. */
const NOT_IN_CATALOG_NAME = /[^A-Za-z0-9_-]/gu;

interface ExternalHttpReadback {
  readonly toolsListResult: JsonRecord | undefined;
}

interface McpStatusInput {
  readonly desktop: readonly AppliedMcpServer[];
  readonly own: readonly OwnMcpServer[];
  /** What `agy`'s catalog holds of these servers; none when it cannot be read, and then nothing is read back. */
  readonly catalog: readonly AgyCatalogServer[] | undefined;
  readonly watches: ReadonlyMap<string, McpWatch>;
  readonly ownWatch: McpWatch | undefined;
  readonly manifests: ReadonlyMap<string, SdkMcpManifest>;
  /** When this session's `agy` last listed a relayed server's tools on the loopback. */
  toolsListedAt(serverName: string): number | undefined;
  /** Undefined for a direct server; a route with no list yet still has readback. */
  readonly externalHttpReadbackOf?: ((serverName: string) => ExternalHttpReadback | undefined) | undefined;
  readonly now: number;
}

/** The catalog folder `agy` names after a server: `Claude Browser` is `Claude_Browser`, `a.b` is `a_b`. */
function agyCatalogNameOf(serverName: string): string {
  return serverName.replace(NOT_IN_CATALOG_NAME, "_");
}

/** Desktop's servers as configured: off when the share keeps one from `agy`, with its transport alone. */
function appliedListOf(parsed: ParsedMcpServers, share?: McpShare): readonly AppliedMcpServer[] {
  const sdk = new Set(parsed.sdkNames);
  const external = new Map(parsed.external.map((server) => [server.name, server]));
  return parsed.allNames.map((name): AppliedMcpServer => {
    let transport: McpTransport = "sdk";
    const server = external.get(name);
    if (!sdk.has(name) && server !== undefined) {
      transport = "stdio";
      if ("type" in server) {
        transport = server.type;
      }
    }
    let status: McpServerStatus = "connected";
    if (shareOfServer(share ?? EMPTY_SHARE, name).isOff) {
      status = "disabled";
    }
    return { name, status, scope: "dynamic", transport };
  });
}

function ownTransportOf(entry: JsonRecord): McpTransport | undefined {
  const kind = stringField(entry, "type");
  if (kind === "sse" || kind === "http" || kind === "stdio") {
    return kind;
  }
  if (stringField(entry, "serverUrl") !== undefined || stringField(entry, "url") !== undefined) {
    return "http";
  }
  if (stringField(entry, "command") !== undefined) {
    return "stdio";
  }
  return undefined;
}

/** The names and transports in `agy`'s own MCP config (`mcpServers`); no other field of an entry is read. */
function ownMcpServersOf(config: unknown): readonly OwnMcpServer[] {
  let servers: JsonRecord | undefined;
  if (isJsonRecord(config)) {
    servers = recordField(config, "mcpServers");
  }
  const own: OwnMcpServer[] = [];
  for (const [name, entry] of Object.entries(servers ?? {})) {
    if (name.length > 0 && isJsonRecord(entry)) {
      const transport = ownTransportOf(entry);
      if (transport !== undefined) {
        own.push({ name, transport, isDisabled: entry.disabled === true });
      }
    }
  }
  return own;
}

/** The servers a request handed to the running `agy`, each watched from `since` until `settledAt`. */
function watchesOf(names: readonly string[], watch: McpWatch): Map<string, McpWatch> {
  return new Map(names.map((name) => [name, watch]));
}

/** A request that does not wait for the servers it adds: they are watched from `at`, the rest keep their watch. */
function unwaitedWatchOf(at: number): McpWatch {
  return { since: at, settledAt: at + UNWAITED_CONNECT_GRACE_MS };
}

/** Connected when `agy` was seen connecting the server since it was handed over; else pending until settled. */
function statusOf(
  watch: McpWatch | undefined,
  hasConnected: boolean,
  now: number,
): { readonly status: McpServerStatus; readonly error?: string } {
  if (hasConnected) {
    return { status: "connected" };
  }
  if (watch !== undefined && now < watch.settledAt) {
    return { status: "pending" };
  }
  return { status: "failed", error: NOT_CONNECTED };
}

function wasSeenSince(watch: McpWatch | undefined, seenAt: number | undefined): boolean {
  return seenAt !== undefined && (watch === undefined || seenAt >= watch.since);
}

/** Desktop accepts both MCP Apps spellings. Never expose other tool metadata in Connectors. */
function appUriOf(tool: JsonRecord): string | undefined {
  const meta = recordField(tool, "_meta");
  const uri = stringField(recordField(meta, "ui"), "resourceUri") ?? stringField(meta, "ui/resourceUri");
  if (uri?.startsWith("ui://") && uri.length > "ui://".length) {
    return uri;
  }
  return undefined;
}

function toolSummariesOf(list: JsonRecord | undefined): readonly McpToolSummary[] | undefined {
  const tools = arrayField(list, "tools").filter(isJsonRecord);
  if (tools.length === 0) {
    return undefined;
  }
  const summaries: McpToolSummary[] = [];
  for (const tool of tools) {
    const name = stringField(tool, "name");
    if (name !== undefined && name.length > 0) {
      summaries.push({ name, description: stringField(tool, "description"), resourceUri: appUriOf(tool) });
    }
  }
  return summaries;
}

function serverInfoOf(manifest: SdkMcpManifest | undefined): AppliedMcpServer["serverInfo"] {
  const announced = recordField(manifest?.initializeResult, "serverInfo");
  const name = stringField(announced, "name");
  const version = stringField(announced, "version");
  if (name === undefined || version === undefined) {
    return undefined;
  }
  return { name, version };
}

function readBackOf(
  row: AppliedMcpServer,
  options: { readonly input: McpStatusInput; readonly watch: McpWatch | undefined },
): AppliedMcpServer {
  const { input, watch } = options;
  if (row.status !== "disabled" && row.transport === "http") {
    const relayed = input.externalHttpReadbackOf?.(row.name);
    if (relayed !== undefined) {
      return {
        ...row,
        ...statusOf(watch, relayed.toolsListResult !== undefined, input.now),
        tools: toolSummariesOf(relayed.toolsListResult),
      };
    }
  }
  const folder = input.catalog?.find((server) => server.name === row.name);
  const tools = folder?.tools.map((tool) => ({ name: tool.name, description: tool.description }));
  if (row.status === "disabled") {
    return { ...row, tools: row.tools ?? tools };
  }
  if (row.transport === "sdk") {
    return {
      ...row,
      ...statusOf(watch, wasSeenSince(watch, input.toolsListedAt(row.name)), input.now),
      tools: row.tools ?? tools,
    };
  }
  if (input.catalog === undefined) {
    return { ...row, tools: row.tools ?? tools };
  }
  return {
    ...row,
    ...statusOf(watch, wasSeenSince(watch, folder?.writtenAtMs), input.now),
    tools: row.tools ?? tools,
  };
}

/** Every row Desktop's Connectors show: Desktop's servers, then `agy`'s own that Desktop did not also hand over. */
function mcpStatusRowsOf(input: McpStatusInput): readonly AppliedMcpServer[] {
  const rows = input.desktop.map((server) => {
    const manifest = input.manifests.get(server.name);
    let row: AppliedMcpServer = server;
    if (server.transport === "sdk") {
      row = {
        ...server,
        tools: toolSummariesOf(manifest?.toolsListResult),
        serverInfo: serverInfoOf(manifest),
      };
    }
    return readBackOf(row, { input, watch: input.watches.get(server.name) });
  });
  for (const row of ownRowsOf(input.desktop, input.own)) {
    rows.push(readBackOf(row, { input, watch: input.ownWatch }));
  }
  return rows;
}

/** `agy`'s own servers as configured, each Desktop did not also hand over: off when its config says so. */
function ownRowsOf(
  desktop: readonly AppliedMcpServer[],
  own: readonly OwnMcpServer[],
): readonly AppliedMcpServer[] {
  const desktopNames = new Set(desktop.map((server) => server.name));
  return own
    .filter((entry) => !desktopNames.has(entry.name))
    .map((server): AppliedMcpServer => {
      let status: McpServerStatus = "connected";
      if (server.isDisabled) {
        status = "disabled";
      }
      return { name: server.name, status, scope: "user", transport: server.transport };
    });
}

/** Every row with no `agy` live: none is connected, so each that is not off has failed, with why. */
function unreachedRowsOf(
  desktop: readonly AppliedMcpServer[],
  options: { readonly own: readonly OwnMcpServer[]; readonly error: string },
): readonly AppliedMcpServer[] {
  return [...desktop, ...ownRowsOf(desktop, options.own)].map((row): AppliedMcpServer => {
    if (row.status === "disabled") {
      return row;
    }
    return { ...row, status: "failed", error: options.error };
  });
}

function uiMetaOf(status: McpServerStatus, resourceUri: string | undefined): JsonRecord | undefined {
  if (status === "connected" && resourceUri !== undefined) {
    return { ui: { resourceUri } };
  }
  return undefined;
}

/**
 * One `mcp_status` row: `config` carries the transport alone, never a command, url, env value or header. Desktop-owned
 * SDK servers (`scope: "dynamic"`, `transport: "sdk"`) omit `config` because Claude Desktop treats any row carrying
 * `config` as an external claimant contesting Desktop's internal server names.
 */
function mcpStatusRecordOf(server: AppliedMcpServer): JsonRecord {
  let config: JsonRecord | undefined;
  if (server.transport !== undefined && !(server.scope === "dynamic" && server.transport === "sdk")) {
    config = { type: server.transport };
  }
  return wireObject([
    ["name", server.name],
    ["status", server.status],
    ["scope", server.scope],
    ["config", config],
    [
      "tools",
      server.tools?.map((tool) =>
        wireObject([
          ["name", tool.name],
          ["description", tool.description],
          ["_meta", uiMetaOf(server.status, tool.resourceUri)],
        ]),
      ),
    ],
    ["serverInfo", server.serverInfo],
    ["error", server.error],
  ]);
}

export type { ExternalHttpReadback, McpStatusInput };
export {
  agyCatalogNameOf,
  appliedListOf,
  appUriOf,
  mcpStatusRecordOf,
  mcpStatusRowsOf,
  ownMcpServersOf,
  ownRowsOf,
  unreachedRowsOf,
  unwaitedWatchOf,
  watchesOf,
};
