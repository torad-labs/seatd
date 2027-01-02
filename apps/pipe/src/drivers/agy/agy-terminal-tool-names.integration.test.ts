import { expect, test } from "bun:test";
import { arrayField, isJsonRecord, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import { parseInitializeMcpRequest } from "../../acp/acp-mcp.policy.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { type OwnershipScene, scene } from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";

const RPC_ID = 7;
const LET_THROUGH = [{ decision: "allow" }];
/** What the launch brings besides what Desktop serves. */
const LAUNCHED = JSON.stringify({
  mcpServers: Object.fromEntries(
    ["notes", "notes_add", "wiki"].map((name) => [name, { type: "stdio", command: "true" }]),
  ),
});

const PARCELS = parseInitializeMcpRequest({ sdkMcpServers: ["parcels"] });

function withServers(): OwnershipScene {
  const s = scene();
  Object.assign(s.wall.queries, { identity: { conversation: "root", model: undefined } });
  Object.assign(s.wall.tools, { asked: PARCELS, launch: [LAUNCHED] });
  return s;
}
/** AGY is about to call a tool: what its hook is answered, and what Desktop is told of the call. */
function call(
  s: OwnershipScene,
  name: string,
  args: JsonRecord = {},
): { answers: JsonRecord[]; cards: unknown[] } {
  const answers: JsonRecord[] = [];
  const from = s.frames.length;
  receiveHook(s.wall, {
    payload: {
      conversationId: "root",
      hookEventName: "PreToolUse",
      stepIdx: from,
      toolCall: { id: `call-${name}-${from}`, name, args },
    },
    gone: new Promise<void>(() => undefined),
    answer: (value: JsonRecord): void => {
      answers.push(value);
    },
  });
  const frames = s.frames.slice(from);
  return {
    answers,
    cards: frames
      .flatMap((frame) => arrayField(recordField(frame, "message"), "content"))
      .filter(isJsonRecord)
      .filter((block) => block.type === "tool_use")
      .map((block) => [block.name, block.input]),
  };
}

test("a server's tool is shown under Desktop's name for it, however AGY calls it", async () => {
  const s = withServers();
  try {
    const known = { answers: LET_THROUGH, cards: [["mcp__wiki__read_page", { page: "a" }]] };
    expect(call(s, "mcp_wiki_read_page", { page: "a", toolSummary: "Reading" })).toEqual(known);
    const generic = Object.fromEntries([
      ["ServerName", "wiki"],
      ["ToolName", "read_page"],
      ["Arguments", { page: "a" }],
    ]);
    expect(call(s, "call_mcp_tool", generic)).toEqual(known);
    // A tool of no server it knows keeps AGY's own name.
    expect(call(s, "mcp_other_tool").cards).toEqual([["mcp_other_tool", {}]]);
  } finally {
    await s.close();
  }
});

/** Plays Desktop for the tools it serves: what it was asked of each call, in order, each answered at once. */
function desktopSide(s: OwnershipScene): {
  requests: unknown[];
  observe(event: Observation): void;
  settled(): Promise<unknown>;
} {
  const requests: unknown[] = [];
  const replies: unknown[] = [];
  const observe = (event: Observation): void => {
    s.wall.routes.observe(event);
    const frame = s.frames.at(-1);
    const request = recordField(frame, "request");
    const id = stringField(frame, "request_id") ?? "";
    if (event.kind === "ask") {
      requests.push(request?.tool_name);
    } else if (event.kind === "toolRpc") {
      requests.push(request?.subtype);
      const rpc = { id: RPC_ID, jsonrpc: "2.0", result: { text: "Lisbon" } };
      queueMicrotask(() =>
        replies.push(s.reply(id, { [wireNames.nativeServerName]: "parcels", [wireNames.mcpResponse]: rpc })),
      );
    }
  };
  return { requests, observe, settled: async () => await Promise.all(replies) };
}
/** AGY calls a tool Desktop serves, through the relay. */
async function relayed(s: OwnershipScene, tool: string): Promise<unknown> {
  const bridge = required(s.wall.tools.bridge);
  const response = await fetch(`${bridge.urlPrefix}/parcels`, {
    method: "POST",
    headers: { [wireNames.authorization]: `Bearer ${bridge.token}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      id: RPC_ID,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: tool, arguments: {} },
    }),
  });
  return await response.json();
}

test("a call of a tool Desktop serves goes to Desktop as it is, and whether to ask anyone is AGY's to say", async () => {
  const s = withServers();
  const { requests, observe, settled } = desktopSide(s);
  try {
    await s.wall.tools.start(PARCELS, observe, [LAUNCHED], {});
    expect(call(s, "mcp_parcels_find")).toEqual({
      answers: LET_THROUGH,
      cards: [["mcp__parcels__find", {}]],
    });
    expect(await relayed(s, "find")).toMatchObject({ result: { text: "Lisbon" } });
    expect(requests).toEqual(["mcp_message"]);
    await settled();
  } finally {
    await s.close();
  }
});

test("a server turned off is called no more, though AGY still has it, and is called again once it is back on", async () => {
  const s = withServers();
  const change = (name: "mcp_toggle" | "mcp_set_servers", payload: JsonRecord): unknown =>
    s.control({ type: "control_request", id: crypto.randomUUID(), name, payload });
  const toggle = (isOn: boolean): unknown => change("mcp_toggle", { serverName: "wiki", enabled: isOn });
  const generic = Object.fromEntries([
    ["ServerName", "wiki"],
    ["ToolName", "read_page"],
    ["Arguments", {}],
  ]);
  try {
    await s.wall.tools.start(PARCELS, () => undefined, [LAUNCHED], {});
    // AGY starts an answer, and has come for every server.
    const met = s.wall.tools.met();
    s.wall.tools.came("parcels");
    await met;
    expect(call(s, "call_mcp_tool", generic).answers).toEqual(LET_THROUGH);
    expect(toggle(false)).toBe("local");
    expect(call(s, "call_mcp_tool", generic).answers).toMatchObject([{ decision: "deny" }]);
    expect(call(s, "mcp_wiki_read_page").answers).toMatchObject([{ decision: "deny" }]);
    expect(call(s, "mcp_notes_find").answers).toEqual(LET_THROUGH);
    // A list that no longer names Desktop's own server takes it away. The launch's servers stay.
    expect(change("mcp_set_servers", { servers: {} })).toBe("local");
    expect(call(s, "mcp_parcels_find").answers).toMatchObject([{ decision: "deny" }]);
    expect(toggle(true)).toBe("local");
    expect(call(s, "call_mcp_tool", generic).answers).toEqual(LET_THROUGH);
    expect(change("mcp_toggle", { serverName: "nobody", enabled: true })).toBe("unavailable");
    expect(change("mcp_toggle", { serverName: "wiki" })).toBe("invalid");
  } finally {
    await s.close();
  }
});
