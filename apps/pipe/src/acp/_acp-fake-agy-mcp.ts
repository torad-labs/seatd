import { isObject, type JsonObject, objectOf, parsed, textOf } from "./_acp-fake-agy-json.ts";
import type { McpServer, World } from "./_acp-fake-agy-wire.adapter.ts";

/*
 * The stand-in `agy`'s MCP client (`_acp-fake-agy.adapter.ts`): it connects the servers named in the MCP config of
 * each folder it was given, as `agy` does when a prompt starts, and calls a tool of one when the test says so.
 */

/** One JSON-RPC request to a server the folders' MCP configs name. */
interface McpCue {
  readonly server: string;
  readonly method: string;
  readonly params: JsonObject;
  /** The request's id, when the test tells its requests apart by it. */
  readonly id?: string | undefined;
}

async function mcpPost(server: McpServer, body: JsonObject): Promise<JsonObject | undefined> {
  const headers: Record<string, string> = {
    ...server.headers,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  };
  if (server.sessionId !== undefined) {
    headers["mcp-session-id"] = server.sessionId;
  }
  const response = await fetch(server.url, { method: "POST", headers, body: JSON.stringify(body) });
  server.sessionId = response.headers.get("mcp-session-id") ?? server.sessionId;
  return parsed(await response.text());
}

function headersOf(entry: JsonObject): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(objectOf(entry, "headers") ?? {})) {
    if (typeof value === "string") {
      headers[name] = value;
    }
  }
  return headers;
}

async function connect(world: World, name: string, entry: JsonObject): Promise<void> {
  const url = textOf(entry, "url");
  if (url === undefined || world.mcp.get(name)?.url === url) {
    return;
  }
  const server: McpServer = { url, headers: headersOf(entry), sessionId: undefined, tools: null };
  world.mcp.set(name, server);
  world.nextMcpId += 1;
  await mcpPost(server, {
    jsonrpc: "2.0",
    id: world.nextMcpId,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "agy", version: "0" } },
  });
  await mcpPost(server, { jsonrpc: "2.0", method: "notifications/initialized" });
  world.nextMcpId += 1;
  const listed = await mcpPost(server, { jsonrpc: "2.0", id: world.nextMcpId, method: "tools/list" });
  server.tools = objectOf(listed, "result")?.tools ?? null;
}

/** Connects every server of the given folders' MCP configs not yet connected. */
async function connectMcpServers(world: World): Promise<void> {
  for (const dir of world.addDirs) {
    const file = Bun.file(`${dir}/.agents/mcp_config.json`);
    let config: JsonObject | undefined;
    if (await file.exists()) {
      config = parsed(await file.text());
    }
    for (const [name, entry] of Object.entries(objectOf(config, "mcpServers") ?? {})) {
      if (isObject(entry)) {
        await connect(world, name, entry);
      }
    }
  }
}

/** One JSON-RPC request to a connected server, answered. */
async function callMcp(world: World, cue: McpCue): Promise<JsonObject> {
  await connectMcpServers(world);
  const server = world.mcp.get(cue.server);
  if (server === undefined) {
    return { error: `no MCP server ${cue.server}`, servers: [...world.mcp.keys()] };
  }
  world.nextMcpId += 1;
  const answer = await mcpPost(server, {
    jsonrpc: "2.0",
    id: cue.id ?? world.nextMcpId,
    method: cue.method,
    params: cue.params,
  });
  return answer ?? { error: "no answer" };
}

export { callMcp, connectMcpServers };
