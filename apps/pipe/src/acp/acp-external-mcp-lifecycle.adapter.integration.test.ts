import { expect, test } from "bun:test";
import type { JsonRecord } from "./acp.types.ts";
import { isJsonRecord, recordField } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { parseMcpShare } from "./acp-mcp-share.policy.ts";

const SERVER = "external-lifecycle";
const ROUTE = "fixture-route";
const SESSION = "fixture-session";
const OK = 200;
const NOT_FOUND = 404;
const FORBIDDEN = 403;
const UNAVAILABLE = 503;
const BAD_GATEWAY = 502;
const SESSION_HEADER = "mcp-session-id";

type Upstream = (request: Request) => Response | Promise<Response>;

function rpcResult(rpc: JsonRecord, result: JsonRecord, sessionId?: string): Response {
  const headers = new Headers();
  if (sessionId !== undefined) {
    headers.set(SESSION_HEADER, sessionId);
  }
  return Response.json({ jsonrpc: "2.0", id: rpc.id, result }, { headers });
}

function initResult(): JsonRecord {
  return {
    protocolVersion: "2025-03-26",
    serverInfo: { name: SERVER, version: "1" },
    capabilities: { tools: {} },
  };
}

async function useBridge(respond: Upstream): Promise<{
  request(
    method: string,
    options?: { readonly rpc?: string; readonly args?: JsonRecord; readonly sessionId?: string },
  ): Promise<Response>;
  description(): JsonRecord | undefined;
  listing(): JsonRecord | undefined;
  close(): Promise<void>;
}> {
  const upstream = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: respond });
  const target = { name: SERVER, type: "http" as const, url: upstream.url.href, headers: [] };
  const { share } = parseMcpShare(JSON.stringify({ servers: { [SERVER]: { bridgeHttp: true } } }));
  const bridge = await startSdkMcpBridge({
    share,
    externalHttpOf: (name: string, routeId: string) => {
      if (name === SERVER && routeId === ROUTE) {
        return target;
      }
    },
    forward: () => Promise.reject(new Error("unexpected SDK call")),
  });
  const url = `${bridge.urlPrefix}/${SERVER}?external-route=${ROUTE}`;
  return {
    request: (method: string, options = {}): Promise<Response> => {
      const headers = new Headers({ authorization: `Bearer ${bridge.token}` });
      const init: RequestInit = { method, headers };
      if (options.sessionId !== undefined) {
        headers.set(SESSION_HEADER, options.sessionId);
      }
      if (options.rpc !== undefined) {
        headers.set("content-type", "application/json");
        init.body = JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: options.rpc,
          params: options.args ?? {},
        });
      }
      return fetch(url, init);
    },
    description: () => bridge.externalDescriptionOf?.(target)?.toolsListResult,
    listing: () => bridge.listedExternalToolsOf?.(target),
    close: async (): Promise<void> => {
      bridge.close();
      await upstream.stop(true);
    },
  };
}

async function rpcOf(request: Request): Promise<JsonRecord> {
  const rpc: unknown = await request.json();
  if (!isJsonRecord(rpc)) {
    throw new Error("expected fixture JSON-RPC");
  }
  return rpc;
}

test("an incomplete handshake is unreachable, and a refused handshake deletes its upstream session", async () => {
  const started = Promise.withResolvers<void>();
  const allowInit = Promise.withResolvers<void>();
  const didDelete = Promise.withResolvers<string | null>();
  const bridge = await useBridge(async (request) => {
    if (request.method === "DELETE") {
      didDelete.resolve(request.headers.get(SESSION_HEADER));
      return new Response(null, { status: 204 });
    }
    const rpc = await rpcOf(request);
    if (rpc.method === "initialize") {
      started.resolve();
      await allowInit.promise;
      return rpcResult(rpc, initResult(), SESSION);
    }
    if (rpc.method === "notifications/initialized") {
      return new Response("upstream not ready", { status: UNAVAILABLE });
    }
    throw new Error("an incomplete connection attempted a tool");
  });
  try {
    const initialize = bridge.request("POST", { rpc: "initialize" });
    await started.promise;
    expect((await bridge.request("POST", { rpc: "tools/list" })).status).toBe(NOT_FOUND);
    allowInit.resolve();
    expect((await initialize).status).toBe(UNAVAILABLE);
    expect(await didDelete.promise).toBe(SESSION);
    expect((await bridge.request("POST", { rpc: "tools/list", sessionId: SESSION })).status).toBe(NOT_FOUND);
  } finally {
    allowInit.resolve();
    await bridge.close();
  }
});

test.each(["tools/list", "tools/call", "GET"])(
  "upstream %s expiry retires the session and permits reinitialization",
  async (operation) => {
    let isExpired = false;
    let generation = 0;
    const bridge = await useBridge(async (request) => {
      if (request.method === "DELETE") {
        return new Response(null, { status: 204 });
      }
      if (request.method === "GET") {
        return new Response("expired", { status: NOT_FOUND });
      }
      const rpc = await rpcOf(request);
      if (rpc.method === "initialize") {
        isExpired = false;
        generation += 1;
        return rpcResult(rpc, initResult(), SESSION);
      }
      if (rpc.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      if (rpc.method === "test/denied") {
        return new Response(null, { status: FORBIDDEN });
      }
      if (isExpired) {
        return new Response("expired", { status: NOT_FOUND });
      }
      return rpcResult(rpc, { tools: [{ name: "call_tool", description: `Catalog ${generation}.` }] });
    });
    try {
      expect((await bridge.request("POST", { rpc: "initialize" })).status).toBe(OK);
      expect((await bridge.request("POST", { rpc: "tools/list", sessionId: SESSION })).status).toBe(OK);
      expect(bridge.listing()).toMatchObject({ tools: [{ description: "Catalog 1." }] });
      isExpired = true;
      let expired: Response;
      if (operation === "GET") {
        expired = await bridge.request("GET", { sessionId: SESSION });
      } else {
        expired = await bridge.request("POST", { rpc: operation, sessionId: SESSION });
      }
      expect(expired.status).toBe(NOT_FOUND);
      expect(bridge.description()).toMatchObject({ tools: [{ description: "Catalog 1." }] });
      expect(bridge.listing()).toBeUndefined();
      expect((await bridge.request("POST", { rpc: "ping", sessionId: SESSION })).status).toBe(NOT_FOUND);
      expect((await bridge.request("POST", { rpc: "initialize" })).status).toBe(OK);
      expect(bridge.listing()).toBeUndefined();
      expect(bridge.description()).toMatchObject({ tools: [{ description: "Catalog 2." }] });
      expect((await bridge.request("POST", { rpc: "tools/list", sessionId: SESSION })).status).toBe(OK);
      expect(bridge.listing()).toMatchObject({ tools: [{ description: "Catalog 2." }] });
      expect((await bridge.request("POST", { rpc: "test/denied", sessionId: SESSION })).status).toBe(
        FORBIDDEN,
      );
      expect(bridge.description()).toBeUndefined();
      expect((await bridge.request("POST", { rpc: "ping", sessionId: SESSION })).status).toBe(NOT_FOUND);
      expect(bridge.description()).toBeUndefined();
    } finally {
      await bridge.close();
    }
  },
);

test("bodyless HTTP requests negotiate SSE and preserve a successful DELETE body", async () => {
  const allowCloseBody = Promise.withResolvers<void>();
  const encoder = new TextEncoder();
  const bridge = await useBridge(async (request) => {
    if (
      request.method === "GET" &&
      request.headers.get("accept") === "text/event-stream" &&
      !request.headers.has("content-type")
    ) {
      return new Response("event: message\ndata: {}\n\n", {
        headers: { "content-type": "text/event-stream" },
      });
    }
    if (request.method === "DELETE" && !request.headers.has("content-type")) {
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller: ReadableStreamDefaultController<Uint8Array>): void {
            controller.enqueue(encoder.encode("session "));
          },
          async pull(controller: ReadableStreamDefaultController<Uint8Array>): Promise<void> {
            await allowCloseBody.promise;
            controller.enqueue(encoder.encode("closed"));
            controller.close();
          },
        }),
      );
    }
    const rpc = await rpcOf(request);
    if (rpc.method === "initialize") {
      return rpcResult(rpc, initResult(), SESSION);
    }
    if (rpc.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    return rpcResult(rpc, { tools: [] });
  });
  try {
    expect((await bridge.request("POST", { rpc: "initialize" })).status).toBe(OK);
    const events = await bridge.request("GET", { sessionId: SESSION });
    expect(await events.text()).toBe("event: message\ndata: {}\n\n");
    const closed = await bridge.request("DELETE", { sessionId: SESSION });
    allowCloseBody.resolve();
    expect(await closed.text()).toBe("session closed");
    expect((await bridge.request("POST", { rpc: "ping", sessionId: SESSION })).status).toBe(NOT_FOUND);
  } finally {
    allowCloseBody.resolve();
    await bridge.close();
  }
});

test("a stateless upstream keeps its own call_tool, without synthetic dispatcher guidance", async () => {
  const bridge = await useBridge(async (request) => {
    const rpc = await rpcOf(request);
    if (rpc.method === "initialize") {
      return rpcResult(rpc, initResult());
    }
    if (rpc.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (rpc.method === "tools/list") {
      return rpcResult(rpc, { tools: [{ name: "call_tool", inputSchema: { type: "object" } }] });
    }
    return rpcResult(rpc, recordField(rpc, "params") ?? {});
  });
  try {
    const init = await bridge.request("POST", { rpc: "initialize" });
    expect(init.headers.has(SESSION_HEADER)).toBe(false);
    expect(await init.text()).not.toContain("Not declared to you");
    const tool = await bridge.request("POST", {
      rpc: "tools/call",
      args: { name: "call_tool", arguments: { custom: true } },
    });
    const result: unknown = await tool.json();
    expect(isJsonRecord(result) && recordField(result, "result")).toEqual({
      name: "call_tool",
      arguments: { custom: true },
    });
  } finally {
    await bridge.close();
  }
});

test("a repeating MCP pagination cursor fails instead of listing indefinitely", async () => {
  const bridge = await useBridge(async (request) => {
    const rpc = await rpcOf(request);
    if (rpc.method === "initialize") {
      return rpcResult(rpc, initResult());
    }
    if (rpc.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    return rpcResult(rpc, { tools: [], nextCursor: "cycle" });
  });
  try {
    expect((await bridge.request("POST", { rpc: "initialize" })).status).toBe(BAD_GATEWAY);
    expect((await bridge.request("POST", { rpc: "tools/list" })).status).toBe(NOT_FOUND);
  } finally {
    await bridge.close();
  }
});
