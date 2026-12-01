import { expect, test } from "bun:test";
import { endpointOf, requestAt } from "./_acp-external-mcp-route.ts";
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
import { arrayField, isJsonRecord } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { parseMcpShare } from "./acp-mcp-share.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const SERVER = "failed-open-http";
const SESSION = "first-agent-session";
const OK = 200;
const NOT_FOUND = 404;
const INTERNAL_ERROR = -32_603;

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

function failedAfterListing(): ReturnType<typeof createFakeAgy> {
  return createFakeAgy(async (method: string, params: JsonRecord): Promise<AcpAnswer> => {
    if (method !== "session/new") {
      return { kind: "result", result: {} };
    }
    const endpoint = endpointOf(params);
    const init = await requestAt(endpoint, "initialize");
    const listed = await requestAt(endpoint, "tools/list", SESSION);
    if (init.status !== OK || listed.status !== OK) {
      throw new Error("the first agent must list the HTTP server before refusing session/new");
    }
    return { kind: "refused", code: INTERNAL_ERROR, message: "fixture refused after listing" };
  });
}

test("an agy that fails after listing a bridged HTTP server cannot make its retry look connected", async () => {
  let wasDeleted = false;
  const upstream = upstreamFor(() => {
    wasDeleted = true;
  });
  const first = failedAfterListing();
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
        return Promise.resolve({ connection, reason: "" });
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
    const old = endpointOf(first.calls.find(({ method }) => method === "session/new")?.params ?? {});
    stdin.push(controlLine("retry", initialize));
    await waitUntil(() => harness.emitted.some((line) => line.subtype === "init"));
    const init = harness.emitted.find((line) => line.subtype === "init");
    expect(arrayField(init, "mcp_servers")).toContainEqual({ name: SERVER, status: "failed" });
    const retry = endpointOf(second.calls.find(({ method }) => method === "session/new")?.params ?? {});
    expect(retry.url).not.toBe(old.url);
    expect((await requestAt(old, "tools/list", SESSION)).status).toBe(NOT_FOUND);
    await waitUntil(() => wasDeleted, "the failed open's upstream session deleted");
  } finally {
    stdin.end();
    await running;
    await upstream.stop(true);
  }
});
