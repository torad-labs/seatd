import { expect, test } from "bun:test";
import type { JsonRecord, SdkMcpManifest } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import type { SdkCaller } from "./acp-sdk-bridge.types.ts";

/*
 * Resilience tests for the loopback SDK MCP bridge:
 * - Never synthesizes `{ result: {} }` when `forward()` resolves `undefined` or throws (returns JSON-RPC -32603).
 * - Unexpected throws inside POST handling return JSON-RPC -32603 instead of raw HTTP 500.
 * - A caller that hangs up aborts its call.
 * - Each `initialize` opens a session of its own, and whoever carries a message out is told which it came in.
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

test("a caller that hangs up on a call aborts it for whoever is carrying it out", async () => {
  const started = Promise.withResolvers<void>();
  const abandoned = Promise.withResolvers<undefined>();
  const bridge = await startSdkMcpBridge({
    forward: (_serverName: string, _message: JsonRecord, options?: { readonly signal: AbortSignal }) => {
      options?.signal.addEventListener("abort", () => abandoned.resolve(undefined));
      started.resolve();
      return abandoned.promise;
    },
    log: (): void => undefined,
  });
  try {
    const caller = new AbortController();
    const call = fetch(`${bridge.urlPrefix}/ccd_session`, {
      method: "POST",
      headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ID_FIRST, method: "tools/call", params: {} }),
      signal: caller.signal,
    });
    await started.promise;
    caller.abort();
    await expect(call).rejects.toThrow();
    expect(await abandoned.promise).toBeUndefined();
  } finally {
    bridge.close();
  }
});

test("a corrupt manifest returns a JSON-RPC error, and is served once it recovers", async () => {
  const logs: string[] = [];
  let isBroken = true;
  const manifest: SdkMcpManifest = {
    initializeResult: { protocolVersion: "2025-11-25" },
    toolsListResult: { tools: [] },
  };
  const bridge = await startSdkMcpBridge({
    forward: () => Promise.resolve({ jsonrpc: "2.0", id: ID_FIRST, result: {} }),
    manifestOf: (serverName: string): SdkMcpManifest | undefined => {
      if (isBroken) {
        throw new Error("corrupt manifest store");
      }
      if (serverName === "ccd_session") {
        return manifest;
      }
      return undefined;
    },
    log: (line: string): void => {
      logs.push(line);
    },
  });
  const initialize = (id: number): Promise<Response> =>
    postJson(`${bridge.urlPrefix}/ccd_session`, bridge.token, {
      jsonrpc: "2.0",
      id,
      method: "initialize",
      params: {},
    });
  try {
    const response = await initialize(ID_UNEXPECTED_THROW);
    expect(response.status).toBe(HTTP_OK);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: JSONRPC_INTERNAL_ERROR, message: expect.stringContaining("corrupt manifest store") },
    });
    expect(logs.some((line) => line.includes("corrupt manifest store"))).toBe(true);

    isBroken = false;
    expect(await (await initialize(ID_FIRST)).json()).toEqual({
      jsonrpc: "2.0",
      id: ID_FIRST,
      result: { protocolVersion: "2025-11-25" },
    });
  } finally {
    bridge.close();
  }
});

test("each connection of the agent's is a session of its own, told with every message it sends", async () => {
  const seen: { readonly method: string | undefined; readonly session: string | undefined }[] = [];
  const bridge = await startSdkMcpBridge({
    forward: (_serverName: string, message: JsonRecord, caller?: SdkCaller) => {
      seen.push({ method: stringField(message, "method"), session: caller?.session });
      return Promise.resolve({ jsonrpc: "2.0", id: ID_FIRST, result: {} });
    },
    log: (): void => undefined,
  });
  const post = (message: JsonRecord, session = ""): Promise<Response> =>
    fetch(`${bridge.urlPrefix}/ccd_session`, {
      method: "POST",
      headers: new Headers([
        ["authorization", `Bearer ${bridge.token}`],
        ["mcp-session-id", session],
      ]),
      body: JSON.stringify({ jsonrpc: "2.0", ...message }),
    });
  try {
    const sessions: string[] = [];
    for (const id of [ID_FIRST, ID_SECOND]) {
      const opened = await post({ id, method: "initialize", params: {} });
      sessions.push(opened.headers.get("mcp-session-id") ?? "");
    }
    const [first, second] = sessions;
    expect(first).toBeTruthy();
    expect(second).toBeTruthy();
    expect(first).not.toBe(second);
    seen.length = 0;
    await post({ id: ID_THIRD, method: "tools/call", params: {} }, first);
    await post({ method: "notifications/cancelled", params: { requestId: ID_THIRD } }, second);
    expect(seen).toEqual([
      { method: "tools/call", session: first },
      { method: "notifications/cancelled", session: second },
    ]);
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
