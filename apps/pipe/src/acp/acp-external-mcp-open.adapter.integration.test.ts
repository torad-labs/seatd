import { expect, test } from "bun:test";
import { type Endpoint, endpointOf, requestAt } from "./_acp-external-mcp-route.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { parseMcpShare } from "./acp-mcp-share.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const SERVER = "failed-open-http";
const SESSION = "first-agent-session";
const OK = 200;
const NOT_FOUND = 404;

function upstreamFor(onDelete: () => void): ReturnType<typeof Bun.serve> {
  return Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request: Request): Promise<Response> {
      if (request.method === "DELETE") {
        onDelete();
        return new Response(null, { status: 204 });
      }
      const rpc: unknown = await request.json();
      if (!isJsonRecord(rpc)) {
        return new Response(null, { status: 400 });
      }
      if (rpc.method === "notifications/initialized") {
        return new Response(null, { status: 202 });
      }
      let result: JsonRecord = { tools: [] };
      if (rpc.method === "initialize") {
        result = {
          protocolVersion: "2025-03-26",
          serverInfo: { name: SERVER, version: "1" },
          capabilities: { tools: {} },
        };
      }
      return Response.json(
        { jsonrpc: "2.0", id: rpc.id, result },
        { headers: { "mcp-session-id": SESSION } },
      );
    },
  });
}

function failedAfterListing(registered: () => Endpoint): ReturnType<typeof createFakeAgy> {
  return createFakeAgy(async (method: string): Promise<AgentAnswer> => {
    if (method !== "open") {
      return { kind: "result", result: {} };
    }
    const endpoint = registered();
    const init = await requestAt(endpoint, "initialize");
    const listed = await requestAt(endpoint, "tools/list", SESSION);
    if (init.status !== OK || listed.status !== OK) {
      throw new Error("the first agent must list the HTTP server before refusing to open");
    }
    return { kind: "refused", message: "fixture refused after listing" };
  });
}

test("an agy that fails after listing a bridged HTTP server cannot make its retry look connected", async () => {
  let wasDeleted = false;
  const upstream = upstreamFor(() => {
    wasDeleted = true;
  });
  const first = failedAfterListing(() => endpointOf(harness.registrations.at(-1)));
  const second = createFakeAgy(() => ({ kind: "result", result: ROSTER_RESULT }));
  const harness = createSessionHarness({ agy: first, argv: [], agyCatalog: [] });
  let next = first;
  const { share } = parseMcpShare(JSON.stringify({ servers: { [SERVER]: { bridgeHttp: true } } }));
  const stdin = createLineStream();
  const running = runAcpSession(
    {
      ...harness.deps,
      mcpShare: share,
      startSdkBridge: startSdkMcpBridge,
      startAgy: () => {
        const { connection } = next;
        next = second;
        return { connection, reason: "" };
      },
    },
    stdin.iterable,
  );
  const initialize = {
    subtype: "initialize",
    mcpServers: { [SERVER]: { type: "http", url: upstream.url.href } },
  };
  try {
    stdin.push(controlLine("first", initialize));
    await waitUntil(() => findControlReply(harness.emitted, "first") !== undefined);
    const old = endpointOf(harness.registrations.at(-1));
    stdin.push(controlLine("retry", initialize));
    await waitUntil(() => harness.emitted.some((line) => line.subtype === "init"));
    const init = harness.emitted.find((line) => line.subtype === "init");
    expect(arrayField(init, "mcp_servers")).toContainEqual({ name: SERVER, status: "pending" });
    const retry = endpointOf(harness.registrations.at(-1));
    expect(retry.url).not.toBe(old.url);
    expect((await requestAt(old, "tools/list", SESSION)).status).toBe(NOT_FOUND);
    await waitUntil(() => wasDeleted, "the failed open's upstream session deleted");
  } finally {
    stdin.end();
    await running;
    await upstream.stop(true);
  }
});
