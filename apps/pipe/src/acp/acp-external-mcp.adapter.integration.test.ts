import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { BUILT_IN_SHARE, parseMcpShare } from "./acp-mcp-share.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const SERVER = "external-test";
const ROUTE_ID = "external-route-1";
const TOOL_COUNT = 65;
const TOOLS_ON_FIRST_PAGE = 40;
const CURSOR = "remaining-tools";
const LAST_TOOL = "tool_64";
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const INTERNAL_ERROR = -32_603;
const FIXTURE_CALL_ID = 3;
const UPSTREAM_AUTH = "Bearer synthetic-upstream-test";
const UPSTREAM_SESSION = "synthetic-upstream-session";
const HTTP_TOOL_SCHEMA = { type: "object", properties: { value: { type: "string" } } };

function reply(request: JsonRecord, result: JsonRecord): Response {
  return Response.json(
    { jsonrpc: "2.0", id: request.id, result },
    {
      headers: { "mcp-session-id": UPSTREAM_SESSION },
    },
  );
}

function catalogFixture(request: JsonRecord): Response {
  const tools = Array.from({ length: TOOL_COUNT }, (_, i) => ({
    name: `tool_${i}`,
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

function rpcFixture(request: JsonRecord): Response {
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
    return catalogFixture(request);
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

function startUpstream(): ReturnType<typeof Bun.serve> {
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
      return rpcFixture(body);
    },
  });
}

test("a large external HTTP catalog stays discoverable and a dispatcher call reaches its authenticated upstream", async () => {
  const upstream = startUpstream();
  const target = {
    name: SERVER,
    type: "http" as const,
    url: upstream.url.href,
    headers: [{ name: "Authorization", value: UPSTREAM_AUTH }],
  };
  const bridge = await startSdkMcpBridge({
    share: BUILT_IN_SHARE,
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
    const hello: unknown = await initialized.json();
    expect(isJsonRecord(hello) && stringField(recordField(hello, "result"), "instructions")).toContain(
      "tool_64",
    );

    const listed = await post(2, "tools/list");
    const list: unknown = await listed.json();
    expect(
      isJsonRecord(list) &&
        arrayField(recordField(list, "result"), "tools")
          .filter(isJsonRecord)
          .map((tool) => tool.name),
    ).toEqual(["call_tool"]);

    const result = await post(FIXTURE_CALL_ID, "tools/call", {
      name: "call_tool",
      arguments: { tool: LAST_TOOL, arguments: { value: "hello" } },
    });
    expect(result.headers.get("content-type")).toContain("text/event-stream");
    expect(await result.text()).toContain('"text":"tool_64:hello"');
  } finally {
    bridge.close();
    await upstream.stop(true);
  }
});

interface Endpoint {
  readonly url: string;
  readonly authorization: string;
}

function endpointOf(frame: JsonRecord): Endpoint {
  const server = arrayField(frame, "mcpServers").find(isJsonRecord);
  const url = stringField(server, "url");
  const authorization = stringField(arrayField(server, "headers").find(isJsonRecord), "value");
  if (url === undefined || authorization === undefined) {
    throw new Error("agy did not get an authenticated MCP registration");
  }
  return { url, authorization };
}

function requestAt(endpoint: Endpoint, method: string, sessionId?: string): Promise<Response> {
  const headers = new Headers({ authorization: endpoint.authorization, "content-type": "application/json" });
  if (sessionId !== undefined) {
    headers.set("mcp-session-id", sessionId);
  }
  return fetch(endpoint.url, {
    method: "POST",
    headers,
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: { protocolVersion: "2025-03-26" } }),
  });
}

function desktopMcpConfig(url: string): JsonRecord {
  return { mcpServers: { [SERVER]: { type: "http", url, headers: { authorization: UPSTREAM_AUTH } } } };
}

test("a refused Desktop server replacement leaves the original authenticated MCP session reachable", async () => {
  const upstream = startUpstream();
  const replacement = startUpstream();
  const nextRoute = Promise.withResolvers<Endpoint>();
  const resume = Promise.withResolvers<void>();
  const agy = createFakeAgy(async (method: string, params: JsonRecord): Promise<AcpAnswer> => {
    if (method === "session/resume") {
      nextRoute.resolve(endpointOf(params));
      await resume.promise;
      return { kind: "refused", code: INTERNAL_ERROR, message: "fixture refused the refresh" };
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const harness = createSessionHarness({ agy, argv: [] });
  const { share } = parseMcpShare(JSON.stringify({ servers: { [SERVER]: { bridgeHttp: true } } }));
  const stdin = createLineStream();
  const running = runAcpSession(
    { ...harness.deps, mcpShare: share, startSdkBridge: startSdkMcpBridge },
    stdin.iterable,
  );
  try {
    stdin.push(controlLine("init", { subtype: "initialize", ...desktopMcpConfig(upstream.url.href) }));
    await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
    const original = endpointOf(agy.calls.find(({ method }) => method === "session/new")?.params ?? {});
    expect((await requestAt(original, "initialize")).headers.get("mcp-session-id")).toBe(UPSTREAM_SESSION);

    stdin.push(
      controlLine("replace", { subtype: "mcp_set_servers", ...desktopMcpConfig(replacement.url.href) }),
    );
    const next = await nextRoute.promise;
    expect(next.url).not.toBe(original.url);
    expect((await requestAt(next, "initialize")).headers.get("mcp-session-id")).toBe(UPSTREAM_SESSION);
    expect((await requestAt(original, "tools/list", UPSTREAM_SESSION)).status).toBe(HTTP_OK);
    resume.resolve();
    await waitUntil(() => findControlReply(harness.emitted, "replace") !== undefined);

    const retired = await requestAt(next, "tools/list", UPSTREAM_SESSION);
    expect(retired.status).toBe(HTTP_NOT_FOUND);
    expect((await requestAt(original, "tools/list", UPSTREAM_SESSION)).status).toBe(HTTP_OK);
  } finally {
    resume.resolve();
    stdin.end();
    await running;
    await Promise.all([upstream.stop(true), replacement.stop(true)]);
  }
});
