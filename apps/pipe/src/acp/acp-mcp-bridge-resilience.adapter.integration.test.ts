import { expect, test } from "bun:test";
import type { JsonRecord, SdkMcpManifest } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";

/*
 * Resilience tests for the loopback SDK MCP bridge:
 * - Never synthesizes `{ result: {} }` when `forward()` resolves `undefined` or throws (returns JSON-RPC -32603).
 * - Unexpected throws inside POST handling return JSON-RPC -32603 instead of raw HTTP 500.
 * - `resetSessions()` clears cached session ids so reconnected `agy` gets a fresh `mcp-session-id`.
 * - `resources/list` and `resources/templates/list` short-circuit only when `capabilities.resources` is absent.
 */

const HTTP_OK = 200;
const JSONRPC_INTERNAL_ERROR = -32_603;
const ID_UNDEFINED_FORWARD = 100;
const ID_THROWN_FORWARD = 101;
const ID_UNEXPECTED_THROW = 50;
const ID_FIRST = 1;
const ID_SECOND = 2;
const ID_THIRD = 3;
const ID_FOURTH = 4;

function postJson(target: string, token: string, body: JsonRecord): Promise<Response> {
  return fetch(target, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("returns JSON-RPC -32603 instead of empty result when forward resolves undefined or throws", async () => {
  const logs: string[] = [];
  const bridge = await startSdkMcpBridge({
    forward: (_serverName: string, message: JsonRecord) => {
      if (message.id === ID_UNDEFINED_FORWARD) {
        return Promise.resolve(undefined);
      }
      return Promise.reject(new Error("desktop channel closed"));
    },
    log: (line: string): void => {
      logs.push(line);
    },
  });
  try {
    const target = `${bridge.urlPrefix}/ccd_session`;
    const missing = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: ID_UNDEFINED_FORWARD,
      method: "tools/call",
      params: { name: "start_session" },
    });
    expect(missing.status).toBe(HTTP_OK);
    expect(await missing.json()).toEqual({
      jsonrpc: "2.0",
      id: ID_UNDEFINED_FORWARD,
      error: { code: JSONRPC_INTERNAL_ERROR, message: expect.stringContaining("returned no response") },
    });

    const thrown = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: ID_THROWN_FORWARD,
      method: "tools/call",
      params: { name: "start_session" },
    });
    expect(thrown.status).toBe(HTTP_OK);
    expect(await thrown.json()).toEqual({
      jsonrpc: "2.0",
      id: ID_THROWN_FORWARD,
      error: { code: JSONRPC_INTERNAL_ERROR, message: expect.stringContaining("desktop channel closed") },
    });
    expect(logs.length).toBeGreaterThanOrEqual(2);
  } finally {
    bridge.close();
  }
});

test("catches unexpected errors in POST handling and returns JSON-RPC -32603 instead of HTTP 500", async () => {
  const logs: string[] = [];
  const bridge = await startSdkMcpBridge({
    forward: () => Promise.resolve({ jsonrpc: "2.0", id: ID_FIRST, result: {} }),
    manifestOf: () => {
      throw new Error("corrupt manifest store");
    },
    log: (line: string): void => {
      logs.push(line);
    },
  });
  try {
    const response = await postJson(`${bridge.urlPrefix}/ccd_session`, bridge.token, {
      jsonrpc: "2.0",
      id: ID_UNEXPECTED_THROW,
      method: "initialize",
      params: {},
    });
    expect(response.status).toBe(HTTP_OK);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: JSONRPC_INTERNAL_ERROR, message: expect.stringContaining("corrupt manifest store") },
    });
    expect(logs.some((line) => line.includes("corrupt manifest store"))).toBe(true);
  } finally {
    bridge.close();
  }
});

test("resetSessions clears cached session ids so reconnected agy receives a fresh mcp-session-id", async () => {
  const manifest: SdkMcpManifest = {
    initializeResult: { protocolVersion: "2025-11-25" },
    toolsListResult: { tools: [] },
  };
  const bridge = await startSdkMcpBridge({
    forward: () => Promise.resolve({ jsonrpc: "2.0", id: ID_FIRST, result: {} }),
    manifestOf: (serverName: string): SdkMcpManifest | undefined => {
      if (serverName === "ccd_session") {
        return manifest;
      }
      return undefined;
    },
  });
  try {
    const target = `${bridge.urlPrefix}/ccd_session`;
    const first = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: ID_FIRST,
      method: "initialize",
      params: {},
    });
    const second = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: ID_SECOND,
      method: "initialize",
      params: {},
    });
    const firstId = first.headers.get("mcp-session-id");
    expect(firstId).toBeTruthy();
    expect(second.headers.get("mcp-session-id")).toBe(firstId);

    bridge.resetSessions?.();

    const third = await postJson(target, bridge.token, {
      jsonrpc: "2.0",
      id: ID_THIRD,
      method: "initialize",
      params: {},
    });
    const thirdId = third.headers.get("mcp-session-id");
    expect(thirdId).toBeTruthy();
    expect(thirdId).not.toBe(firstId);
  } finally {
    bridge.close();
  }
});

const RESOURCE_MANIFESTS = new Map<string, SdkMcpManifest>([
  [
    "tools_only",
    {
      initializeResult: { protocolVersion: "2025-11-25", capabilities: { tools: {} } },
      toolsListResult: { tools: [] },
    },
  ],
  [
    "with_resources",
    {
      initializeResult: { protocolVersion: "2025-11-25", capabilities: { resources: { subscribe: true } } },
      toolsListResult: { tools: [] },
    },
  ],
]);

function resourceReplyOf(message: JsonRecord): JsonRecord {
  if (message.method === "resources/list") {
    return {
      jsonrpc: "2.0",
      id: message.id,
      result: { resources: [{ uri: "file:///doc.md", name: "doc" }] },
    };
  }
  return {
    jsonrpc: "2.0",
    id: message.id,
    result: { resourceTemplates: [{ uriTemplate: "file:///{path}", name: "file" }] },
  };
}

test("short-circuits resources/list only when manifest omits resources capability, forwarding capable servers", async () => {
  const forwarded: { readonly serverName: string; readonly method: string | undefined }[] = [];
  const bridge = await startSdkMcpBridge({
    forward: (serverName: string, message: JsonRecord) => {
      forwarded.push({ serverName, method: stringField(message, "method") });
      return Promise.resolve(resourceReplyOf(message));
    },
    manifestOf: (serverName: string) => RESOURCE_MANIFESTS.get(serverName),
  });
  try {
    const emptyRes = await postJson(`${bridge.urlPrefix}/tools_only`, bridge.token, {
      jsonrpc: "2.0",
      id: ID_FIRST,
      method: "resources/list",
      params: {},
    });
    const emptyTpl = await postJson(`${bridge.urlPrefix}/tools_only`, bridge.token, {
      jsonrpc: "2.0",
      id: ID_SECOND,
      method: "resources/templates/list",
      params: {},
    });
    expect(await emptyRes.json()).toEqual({ jsonrpc: "2.0", id: ID_FIRST, result: { resources: [] } });
    expect(await emptyTpl.json()).toEqual({
      jsonrpc: "2.0",
      id: ID_SECOND,
      result: { resourceTemplates: [] },
    });
    expect(forwarded).toHaveLength(0);

    const liveRes = await postJson(`${bridge.urlPrefix}/with_resources`, bridge.token, {
      jsonrpc: "2.0",
      id: ID_THIRD,
      method: "resources/list",
      params: {},
    });
    const liveTpl = await postJson(`${bridge.urlPrefix}/with_resources`, bridge.token, {
      jsonrpc: "2.0",
      id: ID_FOURTH,
      method: "resources/templates/list",
      params: {},
    });
    expect(await liveRes.json()).toEqual({
      jsonrpc: "2.0",
      id: ID_THIRD,
      result: { resources: [{ uri: "file:///doc.md", name: "doc" }] },
    });
    expect(await liveTpl.json()).toEqual({
      jsonrpc: "2.0",
      id: ID_FOURTH,
      result: { resourceTemplates: [{ uriTemplate: "file:///{path}", name: "file" }] },
    });
    expect(forwarded).toEqual([
      { serverName: "with_resources", method: "resources/list" },
      { serverName: "with_resources", method: "resources/templates/list" },
    ]);
  } finally {
    bridge.close();
  }
});
