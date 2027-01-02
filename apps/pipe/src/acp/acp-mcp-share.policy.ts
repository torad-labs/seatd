import type { McpShare, ServerShare } from "./acp-mcp-share.types.ts";

/*
 * The person's MCP share: which of Desktop's MCP servers a `seatd-pipe --agy` session keeps from the agent (`off`)
 * and which external Streamable HTTP servers it routes through its bridge (`bridgeHttp`), as the file named by
 * `--agy-mcp-share` says, server by server. Nothing is off and nothing is routed unless that file says so. Every
 * tool reaches the agent whole (`acp-agy-registration.policy.ts`).
 */

const NON_CATALOG_CHAR = /[^A-Za-z0-9_-]/gu;

/** The share with nothing off and nothing routed. */
const EMPTY_SHARE: McpShare = { servers: new Map() };

/** What the share says of `serverName`, by its exact name or the name `agy`'s catalog gives it. */
function shareOfServer(share: McpShare, serverName: string): ServerShare {
  const named = share.servers.get(serverName) ?? share.servers.get(serverName.replace(NON_CATALOG_CHAR, "_"));
  return { isOff: false, ...named };
}

/** `share` with the server turned off or on, and everything else the share says of it kept. */
function shareWith(share: McpShare, serverName: string, isOff: boolean): McpShare {
  return {
    servers: new Map([...share.servers, [serverName, { ...shareOfServer(share, serverName), isOff }]]),
  };
}

export { EMPTY_SHARE, shareOfServer, shareWith };
