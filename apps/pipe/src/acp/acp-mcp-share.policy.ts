import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, recordField } from "./acp-json.policy.ts";
import type { McpShare, ServerShare } from "./acp-mcp-share.types.ts";

/*
 * The person's MCP share: which of Desktop's MCP servers a `seatd-pipe --agy` session keeps from the agent (`off`)
 * and which external Streamable HTTP servers it routes through its bridge (`bridgeHttp`), as the file named by
 * `--agy-mcp-share` says, server by server. Nothing is off and nothing is routed unless that file says so. Every
 * tool reaches the agent whole (`acp-agy-registration.policy.ts`).
 */

const NON_CATALOG_CHAR = /[^A-Za-z0-9_-]/gu;
const SHARE_KEYS = new Set(["servers"]);
const SERVER_KEYS = new Set(["off", "bridgeHttp"]);

interface ParsedShare {
  readonly share: McpShare;
  readonly warnings: readonly string[];
}

function strayKeys(record: JsonRecord, known: ReadonlySet<string>, at: string): readonly string[] {
  return Object.keys(record)
    .filter((key) => !known.has(key))
    .map((key) => `unknown key ${at}${key} is ignored`);
}

function serverShareOf(name: string, record: JsonRecord, warnings: string[]): Partial<ServerShare> {
  warnings.push(...strayKeys(record, SERVER_KEYS, `servers.${name}.`));
  const entries: [keyof ServerShare, boolean][] = [];
  if (typeof record.off === "boolean") {
    entries.push(["isOff", record.off]);
  }
  if (typeof record.bridgeHttp === "boolean") {
    entries.push(["isHttpBridged", record.bridgeHttp]);
  }
  return Object.fromEntries(entries);
}

/** The share with nothing off and nothing routed. */
const EMPTY_SHARE: McpShare = { servers: new Map() };

/** The share `text`, a share file's contents, describes; a file that is not a JSON object changes nothing. */
function parseMcpShare(text: string): ParsedShare {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) {
      throw error;
    }
    return { share: EMPTY_SHARE, warnings: ["the MCP share file is not JSON and is ignored"] };
  }
  if (!isJsonRecord(parsed)) {
    return { share: EMPTY_SHARE, warnings: ["the MCP share file is not an object and is ignored"] };
  }
  const warnings: string[] = [...strayKeys(parsed, SHARE_KEYS, "")];
  const servers = new Map<string, Partial<ServerShare>>();
  for (const [name, entry] of Object.entries(recordField(parsed, "servers") ?? {})) {
    if (isJsonRecord(entry)) {
      servers.set(name, serverShareOf(name, entry, warnings));
    } else {
      warnings.push(`servers.${name} must be an object`);
    }
  }
  return { share: { servers }, warnings };
}

/** What the share says of `serverName`, by its exact name or the name `agy`'s catalog gives it. */
function shareOfServer(share: McpShare, serverName: string): ServerShare {
  const named = share.servers.get(serverName) ?? share.servers.get(serverName.replace(NON_CATALOG_CHAR, "_"));
  return { isOff: false, ...named };
}

/** The share with one server turned off or on, as the person asked in the session. */
function shareWith(share: McpShare, serverName: string, isOff: boolean): McpShare {
  return {
    servers: new Map([...share.servers, [serverName, { ...shareOfServer(share, serverName), isOff }]]),
  };
}

export type { ParsedShare };
export { EMPTY_SHARE, parseMcpShare, shareOfServer, shareWith };
