import { expect, test } from "bun:test";
import { resultOf } from "./_acp-external-mcp-route.ts";

import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { EMPTY_SHARE } from "./acp-mcp-share.policy.ts";

const SERVER = "external-test";
const ROUTE_ID = "external-route-1";
const APP_URI = "ui://external/view";
const TOOL_COUNT = 65;
const TOOLS_ON_FIRST_PAGE = 40;
const CURSOR = "remaining-tools";
const LAST_TOOL = "tool_64";
const ORIGINAL_TOOL = "tool_0";

const HTTP_OK = 200;

const FIXTURE_CALL_ID = 3;
const UPSTREAM_AUTH = "Bearer synthetic-upstream-test";
const UPSTREAM_SESSION = "synthetic-upstream-session";
const HTTP_TOOL_SCHEMA = { type: "object", properties: { value: { type: "string" } } };

function reply(request: JsonRecord, result: JsonRecord): Response {
  const headers = { "mcp-session-id": UPSTREAM_SESSION };
  return Response.json({ jsonrpc: "2.0", id: request.id, result }, { headers });
}

function catalogFixture(request: JsonRecord, firstTool: string): Response {
  const names = [firstTool];
  const tools = Array.from({ length: TOOL_COUNT }, (_, i) => ({
    name: names[i] ?? `tool_${i}`,
    ...(i === 0 && wireObject([["_meta", { "ui/resourceUri": APP_URI }]])),
    description: `Return the supplied value from tool ${i}.`,
    inputSchema: HTTP_TOOL_SCHEMA,
  }));
  if (stringField(recordField(request, "params"), "cursor") === CURSOR) {
    return reply(request, { tools: tools.slice(TOOLS_ON_FIRST_PAGE), nextCursor: "" });
  }
  const page = { tools: tools.slice(0, TOOLS_ON_FIRST_PAGE), nextCursor: CURSOR };
  const payload = JSON.stringify({ jsonrpc: "2.0", id: request.id, result: page });
  return new Response(`event: ping\r\ndata: keepalive\r\n\r\nevent: message\r\ndata: ${payload}\r\n\r\n`, {
    headers: { "content-type": "Text/Event-Stream" },
  });
}

function rpcFixture(request: JsonRecord, firstTool: string): Response {
  const method = stringField(request, "method");
  if (method === "initialize") {
    return reply(request, {
      protocolVersion: "2025-03-26",
      serverInfo: { name: SERVER, version: "1" },
      capabilities: { tools: {} },
    });
  }
  if (method === "notifications/initialized") {
    return new Response(null, { status: 202 });
  }
  if (method === "tools/list") {
    return catalogFixture(request, firstTool);
  }
  if (method === "resources/read" && recordField(request, "params")?.uri === APP_URI) {
    return reply(request, { contents: [{ uri: APP_URI, text: firstTool }] });
  }
  const params = recordField(request, "params");
  const payload = JSON.stringify({
    jsonrpc: "2.0",
    id: request.id,
    result: {
      content: [
        {
          type: "text",
          text: `${stringField(params, "name")}:${stringField(recordField(params, "arguments"), "value")}`,
        },
      ],
    },
  });
  return new Response(`event: message\ndata: ${payload}\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

function startUpstream(firstTool = ORIGINAL_TOOL): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      if (request.headers.get("authorization") !== UPSTREAM_AUTH) {
        return new Response(null, { status: 401 });
      }
      if (request.method === "GET") {
        return new Response(null, { status: 405 });
      }
      if (request.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      const body: unknown = await request.json();
      if (!isJsonRecord(body)) {
        return new Response(null, { status: 400 });
      }
      if (body.method !== "initialize" && request.headers.get("mcp-session-id") !== UPSTREAM_SESSION) {
        return new Response(null, { status: 404 });
      }
      return rpcFixture(body, firstTool);
    },
  });
}

test("a large external HTTP catalog is listed whole and a call to any tool reaches its authenticated upstream", async () => {
  const upstream = startUpstream();
  const target = {
    name: SERVER,
    type: "http" as const,
    url: upstream.url.href,
    headers: [{ name: "Authorization", value: UPSTREAM_AUTH }],
  };
  const bridge = await startSdkMcpBridge({
    share: EMPTY_SHARE,
    externalHttpOf: (name: string, routeId: string) => {
      if (name === SERVER && routeId === ROUTE_ID) {
        return target;
      }
    },
    forward: () => Promise.reject(new Error("external MCP must not go to Desktop")),
  });
  const headers = new Headers({
    authorization: `Bearer ${bridge.token}`,
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
  });
  const post = (id: number, method: string, params: JsonRecord = {}): Promise<Response> =>
    fetch(`${bridge.urlPrefix}/${SERVER}?external-route=${ROUTE_ID}`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
  try {
    const initialized = await post(1, "initialize", { protocolVersion: "2025-03-26" });
    expect(initialized.status).toBe(HTTP_OK);
    expect(initialized.headers.get("mcp-session-id")).toBe(UPSTREAM_SESSION);
    headers.set("mcp-session-id", UPSTREAM_SESSION);
    expect(await resultOf(initialized)).toEqual({
      protocolVersion: "2025-03-26",
      serverInfo: { name: SERVER, version: "1" },
      capabilities: { tools: {} },
    });

    const tools = arrayField(await resultOf(await post(2, "tools/list")), "tools").filter(isJsonRecord);
    expect(tools).toHaveLength(TOOL_COUNT);
    expect(tools.at(-1)).toEqual({
      name: LAST_TOOL,
      description: "Return the supplied value from tool 64.",
      inputSchema: HTTP_TOOL_SCHEMA,
    });

    const result = await post(FIXTURE_CALL_ID, "tools/call", {
      name: LAST_TOOL,
      arguments: { value: "hello" },
    });
    expect(result.headers.get("content-type")).toContain("text/event-stream");
    expect(await result.text()).toContain('"text":"tool_64:hello"');
  } finally {
    bridge.close();
    await upstream.stop(true);
  }
});
