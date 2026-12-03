import type { AcpMcpServer, JsonRecord, NameValuePair } from "./acp.types.ts";

/*
 * How `seatd-pipe --acp` hands `agy` its MCP servers: as the `mcp_config.json` of a folder `agy` is given, never over
 * ACP. `agy` declares every tool of a server registered over ACP to the model up front and holds all of them, with
 * the person's skills and subagents, to one token budget no setting raises, dropping whole tools past it (measured
 * with agy 1.5.22, December 2026: of Desktop's 160 tools, 27 stayed callable). A server it reads from a config file
 * is lazy instead: listed by name, each tool's whole definition written to `agy`'s own schema file and called through
 * `call_mcp_tool`, outside that budget, so every tool stays callable whatever else the person installed.
 */

function recordOfPairs(pairs: readonly NameValuePair[]): JsonRecord {
  return Object.fromEntries(pairs.map((pair) => [pair.name, pair.value]));
}

function configEntryOf(server: AcpMcpServer): JsonRecord {
  if ("type" in server) {
    if (server.headers.length === 0) {
      return { url: server.url };
    }
    return { url: server.url, headers: recordOfPairs(server.headers) };
  }
  return { command: server.command, args: [...server.args], env: recordOfPairs(server.env) };
}

/** The `mcp_config.json` that registers `servers` with `agy`, the last of two with one name standing. */
function agyMcpConfigOf(servers: readonly AcpMcpServer[]): JsonRecord {
  return { mcpServers: Object.fromEntries(servers.map((server) => [server.name, configEntryOf(server)])) };
}

export { agyMcpConfigOf };
