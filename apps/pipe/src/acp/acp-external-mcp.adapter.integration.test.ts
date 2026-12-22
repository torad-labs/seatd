import { expect, test } from "bun:test";
import { type Endpoint, endpointOf, requestAt, resultOf } from "./_acp-external-mcp-route.ts";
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
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { EMPTY_SHARE, parseMcpShare } from "./acp-mcp-share.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const SERVER = "external-test";
const ROUTE_ID = "external-route-1";
const APP_URI = "ui://external/view";
const TOOL_COUNT = 65;
const TOOLS_ON_FIRST_PAGE = 40;
const CURSOR = "remaining-tools";
const LAST_TOOL = "tool_64";
const ORIGINAL_TOOL = "tool_0";
const REPLACEMENT_TOOL = "replacement_tool";
const HTTP_OK = 200;
const HTTP_NOT_FOUND = 404;
const INTERNAL_ERROR = -32_603;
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

function desktopMcpConfig(url: string): JsonRecord {
  return { mcpServers: { [SERVER]: { type: "http", url, headers: { authorization: UPSTREAM_AUTH } } } };
}

const REPLACEMENTS = {
  accepted: {
    during: "ping",
    beforeListing: "pending",
    next: HTTP_OK,
    old: HTTP_NOT_FOUND,
    final: REPLACEMENT_TOOL,
  },
  refused: {
    during: "tools/list",
    beforeListing: "connected",
    next: HTTP_NOT_FOUND,
    old: HTTP_OK,
    final: ORIGINAL_TOOL,
  },
} as const;

function routeAgent(
  outcome: keyof typeof REPLACEMENTS,
  resume: Promise<void>,
  reportReplacement: (endpoint: Endpoint) => void,
): ReturnType<typeof createFakeAgy> {
  return createFakeAgy(async (method, params): Promise<AcpAnswer> => {
    if (method === "session/new") {
      const endpoint = endpointOf(params);
      await requestAt(endpoint, "initialize");
      await requestAt(endpoint, "tools/list", UPSTREAM_SESSION);
    } else if (method === "session/resume") {
      reportReplacement(endpointOf(params));
      await resume;
      if (outcome === "refused") {
        return { kind: "refused", code: INTERNAL_ERROR, message: "fixture refused the refresh" };
      }
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
}

async function connector(
  id: string,
  input: ReturnType<typeof createLineStream>,
  emitted: readonly JsonRecord[],
): Promise<unknown> {
  input.push(controlLine(id, { subtype: "mcp_status" }));
  await waitUntil(() => findControlReply(emitted, id) !== undefined);
  const response = recordField(findControlReply(emitted, id), "response");
  return arrayField(recordField(response, "response"), "mcpServers").find(
    (row) => isJsonRecord(row) && row.name === SERVER,
  );
}

function connectedTo(tool: string): JsonRecord {
  return {
    status: "connected",
    config: { type: "http" },
    tools: expect.arrayContaining([expect.objectContaining({ name: tool })]),
  };
}

test.each(["accepted", "refused"] as const)(
  "Desktop reads the live HTTP route when replacement is %s",
  async (outcome) => {
    const upstream = startUpstream();
    const replacement = startUpstream(REPLACEMENT_TOOL);
    const nextRoute = Promise.withResolvers<Endpoint>();
    const resume = Promise.withResolvers<void>();
    const expected = REPLACEMENTS[outcome];
    const agy = routeAgent(outcome, resume.promise, nextRoute.resolve);
    const catalog = [{ name: SERVER, writtenAtMs: 0, tools: [] }];
    const harness = createSessionHarness({ agy, argv: [], agyCatalog: catalog });
    const { share } = parseMcpShare(
      JSON.stringify({
        servers: { [SERVER]: { bridgeHttp: true } },
      }),
    );
    const stdin = createLineStream();
    const running = runAcpSession(
      { ...harness.deps, mcpShare: share, startSdkBridge: startSdkMcpBridge },
      stdin.iterable,
    );
    const status = (id: string): Promise<unknown> => connector(id, stdin, harness.emitted);
    try {
      stdin.push(controlLine("init", { subtype: "initialize", ...desktopMcpConfig(upstream.url.href) }));
      await waitUntil(() => harness.emitted.some((line) => line.subtype === "init"));
      const init = harness.emitted.find((line) => line.subtype === "init");
      expect(arrayField(init, "mcp_servers")).toContainEqual({ name: SERVER, status: "connected" });
      expect(await status("original")).toMatchObject(connectedTo(ORIGINAL_TOOL));

      // Even a fresh machine-wide catalog cannot show that this session reached the replacement.
      catalog[0] = { name: SERVER, writtenAtMs: Number.MAX_SAFE_INTEGER, tools: [] };
      stdin.push(
        controlLine("replace", { subtype: "mcp_set_servers", ...desktopMcpConfig(replacement.url.href) }),
      );
      const original = endpointOf(agy.calls.find(({ method }) => method === "session/new")?.params ?? {});
      const next = await nextRoute.promise;
      expect((await requestAt(next, "initialize")).headers.get("mcp-session-id")).toBe(UPSTREAM_SESSION);
      expect((await requestAt(next, expected.during, UPSTREAM_SESSION)).status).toBe(HTTP_OK);
      expect(await status("during")).toMatchObject(connectedTo(ORIGINAL_TOOL));

      resume.resolve();
      await waitUntil(() => findControlReply(harness.emitted, "replace") !== undefined);
      expect(await status("before-proposed-list")).toMatchObject({ status: expected.beforeListing });
      expect((await requestAt(next, "tools/list", UPSTREAM_SESSION)).status).toBe(expected.next);
      expect(await status("final")).toMatchObject(connectedTo(expected.final));
      stdin.push(controlLine("read", { subtype: "mcp_read_resource", serverName: SERVER, uri: APP_URI }));
      await waitUntil(() => findControlReply(harness.emitted, "read") !== undefined);
      expect(findControlReply(harness.emitted, "read")).toMatchObject({
        response: { subtype: "success", response: { contents: [{ uri: APP_URI, text: expected.final }] } },
      });
      expect((await requestAt(original, "tools/list", UPSTREAM_SESSION)).status).toBe(expected.old);
    } finally {
      resume.resolve();
      stdin.end();
      await running;
      await Promise.all([upstream.stop(true), replacement.stop(true)]);
    }
  },
);
