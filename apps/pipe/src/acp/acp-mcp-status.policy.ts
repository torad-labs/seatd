import type { JsonRecord } from "./acp.types.ts";

import { wireObject } from "./acp-json.policy.ts";

import type { AppliedMcpServer, McpServerStatus } from "./acp-mcp-status.types.ts";

/*
 * The rows of Desktop's Connectors for a session on `agy`, in Claude Code's `mcp_status` shape: Desktop's servers
 * (`scope: "dynamic"`) and `agy`'s own (`scope: "user"`), each with its transport, its tools and a status read back
 * from this session. A shared account catalog supplies descriptions, never proof of a connection. A session
 * relay witnesses its own tools/list. A direct server can confirm itself by answering this owner's tool call.
 */

/** Every character `agy` 1.5.15 keeps in a catalog folder's name; each other one, astral or not, becomes `_`. */
const NOT_IN_CATALOG_NAME = /[^A-Za-z0-9_-]/gu;

/** The catalog folder `agy` names after a server: `Claude Browser` is `Claude_Browser`, `a.b` is `a_b`. */
function agyCatalogNameOf(serverName: string): string {
  return serverName.replace(NOT_IN_CATALOG_NAME, "_");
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

export { agyCatalogNameOf, mcpStatusRecordOf };
