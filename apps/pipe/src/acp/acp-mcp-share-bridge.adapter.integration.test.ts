import { expect, test } from "bun:test";
import type { JsonRecord, SdkMcpManifest } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { parseMcpShare } from "./acp-mcp-share.policy.ts";
import type { McpShare } from "./acp-mcp-share.types.ts";

/*
 * The bridge holds each Desktop server to its share of `agy`'s tool budget: `tools/list` declares the eager tools and
 * one dispatcher, and a dispatcher call reaches Desktop as the call of the tool it names. Desktop here is a fake at
 * the edge that records what it is sent.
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

/** A server the share does not name, handed whole, with a tool of its own named as the dispatcher. */
const OWN_TOOLS: JsonRecord = {
  tools: [{ name: "call_tool", description: "This server's own tool.", inputSchema: { type: "object" } }],
};

const SHARE: McpShare = parseMcpShare(
  '{"servers": {"ccd_sidebar": {"eager": ["list_groups"]}, "ccd_turn": {"eager": "*"}}}',
).share;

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

function toolNamesIn(reply: JsonRecord): readonly string[] {
  return arrayField(recordField(reply, "result"), "tools")
    .filter(isJsonRecord)
    .map((tool) => stringField(tool, "name") ?? "");
}

test("declares a dispatcher for both partially and fully eager Desktop servers", async () => {
  const bridge = await startSharedBridge([]);
  try {
    const sidebar = await rpc(bridge, "ccd_sidebar", { jsonrpc: "2.0", id: 1, method: "tools/list" });
    expect(toolNamesIn(sidebar)).toEqual(["list_groups", "call_tool"]);
    const turn = await rpc(bridge, "ccd_turn", { jsonrpc: "2.0", id: 2, method: "tools/list" });
    expect(toolNamesIn(turn)).toEqual(["update_plan", "call_tool"]);
    const init = await rpc(bridge, "ccd_sidebar", {
      jsonrpc: "2.0",
      id: 3,
      method: "initialize",
      params: {},
    });
    expect(stringField(recordField(init, "result"), "instructions")).toContain(
      'called through `call_tool` with `{ tool: "<tool>", arguments: { ... } }`: set_pinned.',
    );
  } finally {
    bridge.close();
  }
});

test("sends a dispatcher call to Desktop as the call of the tool it names, arguments given any way", async () => {
  const seen: Seen[] = [];
  const bridge = await startSharedBridge(seen);
  try {
    const asObject = { tool: "set_pinned", arguments: { sessionIds: ["a"], pinned: true } };
    const asString = { tool: "set_pinned", arguments: JSON.stringify({ sessionIds: ["b"], pinned: false }) };
    const beside = { tool: "set_pinned", sessionIds: ["c"], pinned: true };
    await listTools(bridge, "ccd_sidebar");
    for (const [index, args] of [asObject, asString, beside].entries()) {
      const reply = await rpc(bridge, "ccd_sidebar", {
        jsonrpc: "2.0",
        id: index,
        method: "tools/call",
        params: { name: "call_tool", arguments: args },
      });
      expect(reply).toEqual({
        jsonrpc: "2.0",
        id: index,
        result: { content: [{ type: "text", text: "ok" }] },
      });
    }
    expect(seen.map((entry) => [entry.serverName, recordField(entry.message, "params")])).toEqual([
      ["ccd_sidebar", { name: "set_pinned", arguments: { sessionIds: ["a"], pinned: true } }],
      ["ccd_sidebar", { name: "set_pinned", arguments: { sessionIds: ["b"], pinned: false } }],
      ["ccd_sidebar", { name: "set_pinned", arguments: { sessionIds: ["c"], pinned: true } }],
    ]);
  } finally {
    bridge.close();
  }
});

test("answers a dispatcher call that names no tool itself, and Desktop never sees it", async () => {
  const seen: Seen[] = [];
  const bridge = await startSharedBridge(seen);
  try {
    await listTools(bridge, "ccd_sidebar");
    const reply = await rpc(bridge, "ccd_sidebar", {
      jsonrpc: "2.0",
      id: 9,
      method: "tools/call",
      params: { name: "call_tool", arguments: { arguments: {} } },
    });
    expect(recordField(reply, "result")).toMatchObject({ isError: true });
    expect(seen).toEqual([]);
  } finally {
    bridge.close();
  }
});

test("a server handed whole keeps its own tool named call_tool: the call goes to Desktop as it is", async () => {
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

test("dispatches eager turn tools with Desktop validation and refuses bare session UUIDs", async () => {
  const seen: Seen[] = [];
  const bridge = await startSharedBridge(seen);
  try {
    const turn = await rpc(bridge, "ccd_turn", { jsonrpc: "2.0", id: 20, method: "tools/list" });
    const [updatePlan] = arrayField(recordField(turn, "result"), "tools").filter(isJsonRecord);
    expect(arrayField(recordField(updatePlan, "inputSchema"), "required")).toEqual(["scope"]);

    await rpc(bridge, "ccd_turn", {
      jsonrpc: "2.0",
      id: 21,
      method: "tools/call",
      params: {
        name: "call_tool",
        arguments: { tool: "update_plan", arguments: { scope: "continuation", advance: true } },
      },
    });
    expect(seen.map((entry) => [entry.serverName, recordField(entry.message, "params")])).toEqual([
      ["ccd_turn", { name: "update_plan", arguments: { advance: true } }],
    ]);

    await listTools(bridge, "ccd_sidebar");
    const refused = await rpc(bridge, "ccd_sidebar", {
      jsonrpc: "2.0",
      id: 22,
      method: "tools/call",
      params: {
        name: "call_tool",
        arguments: { tool: "set_pinned", arguments: { sessionIds: ["seat_9"], pinned: true } },
      },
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

test("lazily derives dispatcher eligibility from manifest when call_tool arrives before tools/list", async () => {
  const seen: Seen[] = [];
  const bridge = await startSharedBridge(seen);
  try {
    const dispatched = await rpc(bridge, "ccd_sidebar", {
      jsonrpc: "2.0",
      id: 30,
      method: "tools/call",
      params: {
        name: "call_tool",
        arguments: { tool: "set_pinned", arguments: { sessionIds: ["local_a"], pinned: true } },
      },
    });
    expect(dispatched).toEqual({
      jsonrpc: "2.0",
      id: 30,
      result: { content: [{ type: "text", text: "ok" }] },
    });

    await rpc(bridge, "own_server", {
      jsonrpc: "2.0",
      id: 31,
      method: "tools/call",
      params: { name: "call_tool", arguments: { direct: true } },
    });

    bridge.resetSessions?.();
    await rpc(bridge, "ccd_sidebar", {
      jsonrpc: "2.0",
      id: 32,
      method: "tools/call",
      params: {
        name: "call_tool",
        arguments: { tool: "set_pinned", arguments: { sessionIds: ["local_b"], pinned: false } },
      },
    });

    expect(seen.map((entry) => [entry.serverName, recordField(entry.message, "params")])).toEqual([
      ["ccd_sidebar", { name: "set_pinned", arguments: { sessionIds: ["local_a"], pinned: true } }],
      ["own_server", { name: "call_tool", arguments: { direct: true } }],
      ["ccd_sidebar", { name: "set_pinned", arguments: { sessionIds: ["local_b"], pinned: false } }],
    ]);
  } finally {
    bridge.close();
  }
});
