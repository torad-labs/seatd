import { expect, test } from "bun:test";
import type { JsonRecord, SdkMcpManifest } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { parseMcpShare } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";

/*
 * The bridge answers for each Desktop server with what Desktop said of it: `tools/list` is Desktop's own list, every
 * tool with its whole description and schema, and a call reaches Desktop as the call of the tool it names. A server
 * the person's share turns off is not there at all. Desktop here is a fake at the edge that records what it is sent.
 */

const HTTP_NOT_FOUND = 404;

const SIDEBAR_TOOLS: JsonRecord = {
  tools: [
    { name: "list_groups", description: "List the sidebar groups.", inputSchema: { type: "object" } },
    {
      name: "set_pinned",
      description: "Pin or unpin sessions.",
      inputSchema: {
        type: "object",
        properties: {
          sessionIds: { type: "array", items: { type: "string" } },
          pinned: { type: "boolean" },
        },
        required: ["sessionIds", "pinned"],
      },
    },
  ],
};

const TURN_TOOLS: JsonRecord = {
  tools: [{ name: "update_plan", description: "Keep the task list.", inputSchema: { type: "object" } }],
};

/** A server with a tool of its own named as the dispatcher the bridge once declared. */
const OWN_TOOLS: JsonRecord = {
  tools: [{ name: "call_tool", description: "This server's own tool.", inputSchema: { type: "object" } }],
};

const SHARE: McpShare = parseMcpShare('{"servers": {"Desktop_Commander": {"off": true}}}').share;

interface Seen {
  readonly serverName: string;
  readonly message: JsonRecord;
}

function startSharedBridge(seen: Seen[]): ReturnType<typeof startSdkMcpBridge> {
  const manifests = new Map<string, SdkMcpManifest>([
    ["ccd_sidebar", { initializeResult: { protocolVersion: "2025-11-25" }, toolsListResult: SIDEBAR_TOOLS }],
    ["ccd_turn", { initializeResult: { protocolVersion: "2025-11-25" }, toolsListResult: TURN_TOOLS }],
    ["own_server", { initializeResult: { protocolVersion: "2025-11-25" }, toolsListResult: OWN_TOOLS }],
  ]);
  return startSdkMcpBridge({
    forward: (serverName: string, message: JsonRecord) => {
      seen.push({ serverName, message });
      return Promise.resolve({
        jsonrpc: "2.0",
        id: message.id,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    },
    manifestOf: (serverName: string) => manifests.get(serverName),
    share: SHARE,
  });
}

async function listTools(
  bridge: { readonly urlPrefix: string; readonly token: string },
  serverName: string,
): Promise<void> {
  await rpc(bridge, serverName, { jsonrpc: "2.0", id: "list", method: "tools/list" });
}

async function rpc(
  bridge: { readonly urlPrefix: string; readonly token: string },
  serverName: string,
  body: JsonRecord,
): Promise<JsonRecord> {
  const response = await fetch(`${bridge.urlPrefix}/${serverName}`, {
    method: "POST",
    headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const parsed: unknown = await response.json();
  if (!isJsonRecord(parsed)) {
    throw new Error("expected a JSON-RPC object");
  }
  return parsed;
}

test("each server's tools/list is Desktop's own list, every tool whole, with nothing declared in their place", async () => {
  const seen: Seen[] = [];
  const bridge = await startSharedBridge(seen);
  try {
    const sidebar = await rpc(bridge, "ccd_sidebar", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(recordField(sidebar, "result")).toEqual(SIDEBAR_TOOLS);
    const turn = await rpc(bridge, "ccd_turn", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(recordField(turn, "result")).toEqual(TURN_TOOLS);
    expect(seen).toEqual([]);
  } finally {
    bridge.close();
  }
});

test("a server's own tool named call_tool is called as any other: the call goes to Desktop as it is", async () => {
  const seen: Seen[] = [];
  const bridge = await startSharedBridge(seen);
  try {
    await listTools(bridge, "own_server");
    await rpc(bridge, "own_server", {
      jsonrpc: "2.0",
      id: 7,
      method: "tools/call",
      params: { name: "call_tool", arguments: { anything: 1 } },
    });
    expect(seen.map((entry) => recordField(entry.message, "params"))).toEqual([
      { name: "call_tool", arguments: { anything: 1 } },
    ]);
  } finally {
    bridge.close();
  }
});

test("a call still gets Desktop's own checks: a step-only update_plan loses scope and a bare session id is refused", async () => {
  const seen: Seen[] = [];
  const bridge = await startSharedBridge(seen);
  try {
    await rpc(bridge, "ccd_turn", {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: { name: "update_plan", arguments: { scope: "continuation", advance: true } },
    });
    expect(seen.map((entry) => [entry.serverName, recordField(entry.message, "params")])).toEqual([
      ["ccd_turn", { name: "update_plan", arguments: { advance: true } }],
    ]);

    const refused = await rpc(bridge, "ccd_sidebar", {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: { name: "set_pinned", arguments: { sessionIds: ["seat_9"], pinned: true } },
    });
    const result = recordField(refused, "result");
    expect(result?.isError).toBe(true);
    const [first] = arrayField(result, "content").filter(isJsonRecord);
    expect(stringField(first, "text")).toContain("local_<uuid>");
    expect(seen).toHaveLength(1);
  } finally {
    bridge.close();
  }
});

test("a server the share turns off is not reachable on the bridge, and Desktop is sent nothing for it", async () => {
  const seen: Seen[] = [];
  const bridge = await startSdkMcpBridge({
    forward: (serverName: string, message: JsonRecord) => {
      seen.push({ serverName, message });
      return Promise.resolve({ jsonrpc: "2.0", id: message.id, result: {} });
    },
    share: parseMcpShare('{"servers": {"Desktop_Commander": {"off": true}}}').share,
  });
  try {
    const call = { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "start_process" } };
    const refused = await fetch(`${bridge.urlPrefix}/Desktop_Commander`, {
      method: "POST",
      headers: { authorization: `Bearer ${bridge.token}`, "content-type": "application/json" },
      body: JSON.stringify(call),
    });
    expect(refused.status).toBe(HTTP_NOT_FOUND);
    await rpc(bridge, "ccd_turn", call);
    expect(seen.map((sent) => sent.serverName)).toEqual(["ccd_turn"]);
  } finally {
    bridge.close();
  }
});
