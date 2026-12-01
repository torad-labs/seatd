import { expect, test } from "bun:test";
import type { JsonRecord, SdkMcpManifest } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";

const HTTP_OK = 200;
const HTTP_ACCEPTED = 202;
const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_NOT_FOUND = 404;

function postJson(target: string, token: string, body: JsonRecord): Promise<Response> {
  return fetch(target, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("rejects unauthenticated requests, returns 404 on .well-known, and answers server/discover locally", async () => {
  const seen: JsonRecord[] = [];
  const bridge = await startSdkMcpBridge({
    forward: (_serverName: string, message: JsonRecord) => {
      seen.push(message);
      return Promise.resolve(undefined);
    },
  });
  try {
    const target = `${bridge.urlPrefix}/ccd_session`;
    const wellKnownUrl = target.replace("/mcp/ccd_session", "/.well-known/oauth-protected-resource");
    expect((await fetch(wellKnownUrl)).status).toBe(HTTP_NOT_FOUND);
    expect((await fetch(target, { method: "POST", body: "{}" })).status).toBe(HTTP_UNAUTHORIZED);
    expect(
      (
        await fetch(target, {
          method: "POST",
          headers: { host: "evil.example.test", authorization: `Bearer ${bridge.token}` },
          body: "{}",
        })
      ).status,
    ).toBe(HTTP_FORBIDDEN);

    const discover = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: 1,
      method: "server/discover",
      params: {},
    });
    expect(discover.status).toBe(HTTP_OK);
    expect(await discover.json()).toEqual({ jsonrpc: "2.0", id: 1, result: {} });
    expect(seen).toHaveLength(0);
  } finally {
    bridge.close();
  }
});

const CCD_MANIFEST: SdkMcpManifest = {
  initializeResult: { protocolVersion: "2025-11-25" },
  toolsListResult: { tools: [{ name: "start_session" }] },
};

function startManifestBridge(
  seen: { readonly serverName: string; readonly message: JsonRecord }[],
): ReturnType<typeof startSdkMcpBridge> {
  return startSdkMcpBridge({
    forward: (serverName: string, message: JsonRecord) => {
      seen.push({ serverName, message });
      if (message.id === undefined) {
        return Promise.resolve(undefined);
      }
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: { echoedMethod: message.method } });
    },
    manifestOf: (serverName: string): SdkMcpManifest | undefined => {
      if (serverName === "ccd_session") {
        return CCD_MANIFEST;
      }
      return undefined;
    },
  });
}

test("serves pre-captured manifest for initialize/tools/list and forwards live tools/call to Desktop", async () => {
  const seen: { readonly serverName: string; readonly message: JsonRecord }[] = [];
  const bridge = await startManifestBridge(seen);
  try {
    const target = `${bridge.urlPrefix}/ccd_session`;
    const init = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: 2,
      method: "initialize",
      params: {},
    });
    expect(init.status).toBe(HTTP_OK);
    expect(init.headers.get("mcp-session-id")).toBeTruthy();
    expect(await init.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 2,
      result: { protocolVersion: "2025-11-25", instructions: expect.stringContaining("start_session") },
    });

    const list = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: 3,
      method: "tools/list",
      params: {},
    });
    expect(await list.json()).toEqual({
      jsonrpc: "2.0",
      id: 3,
      result: { tools: [{ name: "start_session", description: "Model IDs: instructions.md" }] },
    });

    const call = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "start_session" },
    });
    expect(await call.json()).toEqual({ jsonrpc: "2.0", id: 4, result: { echoedMethod: "tools/call" } });

    const notified = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notified.status).toBe(HTTP_ACCEPTED);
    expect(
      (await fetch(target, { method: "DELETE", headers: { authorization: `Bearer ${bridge.token}` } }))
        .status,
    ).toBe(HTTP_OK);
    expect(seen.map((entry) => entry.message.method)).toEqual(["tools/call", "notifications/initialized"]);
  } finally {
    bridge.close();
  }
});

const ID_INIT = 10;
const ID_CACHED_LIST = 11;
const ID_LIVE_LIST = 12;

const VERBOSE_TOOLS_LIST: JsonRecord = {
  tools: [
    wireObject([
      ["name", "create_scheduled_task"],
      [
        "description",
        "Create a recurring task. Extra multi-paragraph guidance that bloats agy's 20,000-token eager customization context budget and causes agy to truncate and disable large Desktop MCP tools.",
      ],
      [
        "inputSchema",
        wireObject([
          ["$schema", "http://json-schema.org/draft-07/schema#"],
          ["type", "object"],
          ["additionalProperties", false],
          ["required", ["cronExpression"]],
          [
            "properties",
            {
              cronExpression: {
                type: "string",
                description: "5-field cron expression in LOCAL time, not UTC.",
              },
            },
          ],
        ]),
      ],
    ]),
  ],
};

const EXPECTED_COMPACTED_LIST: JsonRecord = {
  tools: [
    {
      name: "create_scheduled_task",
      description: "Create a recurring task.",
      inputSchema: {
        type: "object",
        required: ["cronExpression"],
        properties: { cronExpression: { type: "string" } },
      },
    },
  ],
};

function startCompactionBridge(): ReturnType<typeof startSdkMcpBridge> {
  return startSdkMcpBridge({
    forward: (_serverName: string, message: JsonRecord) => {
      if (message.method === "tools/list") {
        return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: VERBOSE_TOOLS_LIST });
      }
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: {} });
    },
    manifestOf: (serverName: string): SdkMcpManifest | undefined => {
      if (serverName === "scheduled-tasks") {
        return { initializeResult: { protocolVersion: "2025-11-25" }, toolsListResult: VERBOSE_TOOLS_LIST };
      }
      return undefined;
    },
  });
}

test("compacts cached and forwarded tools/list schemas while retaining parameter docs in initialize.instructions", async () => {
  const bridge = await startCompactionBridge();
  try {
    const cachedInit = await postJson(`${bridge.urlPrefix}/scheduled-tasks`, bridge.token, {
      jsonrpc: "2.0",
      id: ID_INIT,
      method: "initialize",
      params: {},
    });
    expect(await cachedInit.json()).toMatchObject({
      result: { instructions: expect.stringContaining("5-field cron expression in LOCAL time, not UTC.") },
    });
    const cachedList = await postJson(`${bridge.urlPrefix}/scheduled-tasks`, bridge.token, {
      jsonrpc: "2.0",
      id: ID_CACHED_LIST,
      method: "tools/list",
      params: {},
    });
    expect(await cachedList.json()).toEqual({
      jsonrpc: "2.0",
      id: ID_CACHED_LIST,
      result: EXPECTED_COMPACTED_LIST,
    });
    const liveList = await postJson(`${bridge.urlPrefix}/uncached-server`, bridge.token, {
      jsonrpc: "2.0",
      id: ID_LIVE_LIST,
      method: "tools/list",
      params: {},
    });
    expect(await liveList.json()).toEqual({
      jsonrpc: "2.0",
      id: ID_LIVE_LIST,
      result: EXPECTED_COMPACTED_LIST,
    });
  } finally {
    bridge.close();
  }
});
