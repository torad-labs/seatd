import { expect, test } from "bun:test";
import { stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { parseInitializeMcpRequest } from "../../acp/acp-mcp.policy.ts";
import type { Dispatch, Observation } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";

import { type OwnershipScene, scene } from "./_ownership-scene.adapter.ts";

const OTHER_ID = 8;

const RPC_ID = 7;
type Outcome = Dispatch | Promise<Dispatch>;
interface Connection {
  invoke(server: string, method: string): Promise<unknown>;
  change(id: string, name: string): Outcome;
  next(): Promise<JsonRecord>;
}
async function connected(s: OwnershipScene): Promise<Connection> {
  const { tools } = s.wall;
  const pending: ReturnType<typeof Promise.withResolvers<JsonRecord>>[] = [];
  const observe: typeof s.wall.routes.observe = (event: Observation): void => {
    s.wall.routes.observe(event);
    if (event.kind === "ask" || event.kind === "toolRpc") {
      pending.shift()?.resolve(required(s.frames.at(-1)));
    }
  };
  function next(): Promise<JsonRecord> {
    const wait = Promise.withResolvers<JsonRecord>();
    pending.push(wait);
    return wait.promise;
  }
  await tools.start(parseInitializeMcpRequest({ sdkMcpServers: ["previous"] }), observe);
  const bridge = required(tools.bridge);
  function invoke(server: string, method: string): Promise<unknown> {
    let selectedParams: JsonRecord;
    if (method === "tools/call") {
      selectedParams = { name: "local", arguments: { original: 1 } };
    } else {
      selectedParams = {};
    }
    return fetch(`${bridge.urlPrefix}/${server}`, {
      method: "POST",
      headers: { [wireNames.authorization]: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        id: 7,
        jsonrpc: "2.0",
        method,
        params: selectedParams,
      }),
    }).then((res) => res.json());
  }
  const change = (id: string, name: string): Dispatch | Promise<Dispatch> =>
    s.control({
      type: "control_request",
      id,
      name: "mcp_set_servers",
      payload: { servers: { [name]: { type: "sdk", name } } },
    });
  return { invoke, change, next };
}
const rpc = (id: number, text: string, server: string): JsonRecord => ({
  [wireNames.nativeServerName]: server,
  [wireNames.mcpResponse]: { id, jsonrpc: "2.0", result: { text } },
});
const flat = (r: JsonRecord): string => required(stringField(r, "request_id"));
test("MCP refresh with two open RPCs preserves each address, and a call goes to Desktop as AGY made it, asking nobody", async () => {
  const s = scene();
  const { tools } = s.wall;
  // Testing the SDK endpoint directly over its private loopback. No tool
  // execution, model, or external provider is involved.
  try {
    const context = await connected(s);
    const { invoke, change, next } = context;
    const called = next();
    const old = invoke("previous", "tools/call");
    const first = await called;
    expect(change("switch", "current")).toBe("local");
    expect(first.request).toMatchObject({
      [wireNames.nativeServerName]: "previous",
      message: { id: 7, params: { name: "local", arguments: { original: 1 } } },
    });
    const listing = next();
    const current = invoke("current", "tools/list");
    const second = await listing;
    expect(second.request).toMatchObject({
      [wireNames.nativeServerName]: "current",
      message: { method: "tools/list", id: 7 },
    });
    expect(first.request_id).not.toBe(second.request_id);
    expect(change("again", "third")).toBe("local");
    expect(s.reply(flat(first), rpc(RPC_ID, "foreign", "current"))).toBe("expired");
    expect(s.reply(flat(first), rpc(OTHER_ID, "stale", "previous"))).toBe("expired");
    expect(tools.calls.size).toBe(2);
    expect(s.reply(flat(second), rpc(RPC_ID, "second", "current"))).toBe("answered");
    expect(s.reply(flat(second), rpc(RPC_ID, "again", "current"))).toBe("expired");
    expect(s.reply(flat(first), rpc(RPC_ID, "first", "previous"))).toBe("answered");
    expect(await current).toMatchObject({ id: 7, result: { text: "second" } });
    expect(await old).toMatchObject({ id: 7, result: { text: "first" } });
    expect(tools.calls.size).toBe(0);
    expect(tools.registered()).toEqual(["third"]);
    expect(await invoke("previous", "tools/call")).toMatchObject({ result: { isError: true } });
    expect(s.frames.filter((f) => f.type === "control_response")).toHaveLength(2);
  } finally {
    await s.close();
  }
});
test("disconnect retires only live MCP reply addresses", async () => {
  const s = scene();
  const { tools } = s.wall;
  try {
    const { next, invoke } = await connected(s);
    const wait = next();
    const pendingRequest = Promise.allSettled([invoke("previous", "tools/list")]);
    const request = await wait;
    tools.close();
    await pendingRequest;
    expect(tools.calls.size).toBe(0);
    expect(s.reply(flat(request), rpc(RPC_ID, "late", "third"))).toBe("expired");
    expect(s.frames.at(-1)).toMatchObject({
      type: "control_cancel_request",
      [wireNames.requestId]: request.request_id,
    });
    expect(s.writes).toEqual([]);
  } finally {
    await s.close();
  }
});
