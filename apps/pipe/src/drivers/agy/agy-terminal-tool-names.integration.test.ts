import { expect, test } from "bun:test";
import { arrayField, isJsonRecord, recordField, stringField } from "../../acp/acp-json.policy.ts";
import type { JsonRecord } from "../../acp/acp-json.types.ts";
import type { Observation } from "../../stream/operation.types.ts";
import { wireNames } from "../../stream/operation-keys.policy.ts";
import { required } from "../../stream/operation-value.policy.ts";
import { type OwnershipScene, scene } from "./_ownership-scene.adapter.ts";
import { receiveHook } from "./agy-terminal-hook.adapter.ts";
import { isAnswered } from "./agy-terminal-leave.adapter.ts";

const RPC_ID = 7;
const FREE = [{ decision: "auto_approve" }];
/** What the launch brings besides what Desktop serves. */
const LAUNCHED = JSON.stringify({
  mcpServers: Object.fromEntries(
    ["notes", "notes_add", "wiki"].map((name) => [name, { type: "stdio", command: "true" }]),
  ),
});

function withServers(launch: readonly string[] = []): OwnershipScene {
  const s = scene(launch);
  Object.assign(s.wall.queries, { identity: { conversation: "root", model: undefined } });
  Object.assign(s.wall.tools, { names: ["parcels"], launch: [LAUNCHED] });
  return s;
}
/** AGY is about to call a tool: what it is answered, and what Desktop is told and asked of it. */
function call(
  s: OwnershipScene,
  name: string,
  args: JsonRecord = {},
): { answers: JsonRecord[]; asked: unknown[]; cards: unknown[] } {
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
  const asks = frames.map((frame) => recordField(frame, "request"));
  return {
    answers,
    asked: asks
      .filter((request) => request?.subtype === "can_use_tool")
      .map((request) => [request?.tool_name, request?.input]),
    cards: frames
      .flatMap((frame) => arrayField(recordField(frame, "message"), "content"))
      .filter(isJsonRecord)
      .filter((block) => block.type === "tool_use")
      .map((block) => [block.name, block.input]),
  };
}

test("a server's tool is shown and asked about under Desktop's name for it, however AGY calls it", async () => {
  const s = withServers();
  try {
    const known = [["mcp__wiki__read_page", { page: "a" }]];
    expect(call(s, "mcp_wiki_read_page", { page: "a", toolSummary: "Reading" })).toEqual({
      answers: [],
      asked: known,
      cards: known,
    });
    const generic = Object.fromEntries([
      ["ServerName", "wiki"],
      ["ToolName", "read_page"],
      ["Arguments", { page: "a" }],
    ]);
    expect(call(s, "call_mcp_tool", generic)).toEqual({ answers: [], asked: known, cards: known });
    // A tool of no server it knows keeps AGY's own name.
    expect(call(s, "mcp_other_tool").asked).toEqual([["mcp_other_tool", {}]]);
  } finally {
    await s.close();
  }
});

test("a tool the launch allows is asked about by nobody, and one it only seems to allow is", async () => {
  const s = withServers([
    "--allowedTools=mcp__notes__list,Bash(echo mcp__notes__drop x),mcp__notes_add__one",
    "--allowedTools",
    "mcp__wiki",
    "--disallowedTools=mcp__wiki__wipe",
  ]);
  try {
    expect(call(s, "mcp_notes_list")).toMatchObject({ answers: FREE, asked: [] });
    expect(call(s, "mcp_wiki_read_page")).toMatchObject({ answers: FREE, asked: [] });
    expect(call(s, "mcp_wiki_wipe").asked).toEqual([["mcp__wiki__wipe", {}]]);
    expect(call(s, "mcp_notes_drop").asked).toEqual([["mcp__notes__drop", {}]]);
    // AGY writes the tool `add_one` of `notes` in the same way, and that one nobody allowed.
    expect(call(s, "mcp_notes_add_one").asked).toEqual([["mcp__notes_add__one", {}]]);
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
      queueMicrotask(() => replies.push(s.reply(id, { behavior: "allow", updatedInput: {} })));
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

test("Desktop is asked once about a tool it serves, where the call reaches it, and never about one it allows", async () => {
  const s = withServers(["--allowedTools=mcp__parcels__weigh"]);
  const { requests, observe, settled } = desktopSide(s);
  const answer = { result: { text: "Lisbon" } };
  try {
    await s.wall.tools.start({ names: ["parcels"], manifests: {} }, observe, [LAUNCHED], {
      isAnswered: (tool: string) => isAnswered(s.wall, tool),
    });
    // AGY's hook lets both through: the card is shown, and nobody is asked there.
    expect(call(s, "mcp_parcels_find")).toEqual({
      answers: FREE,
      asked: [],
      cards: [["mcp__parcels__find", {}]],
    });
    expect(call(s, "mcp_parcels_weigh")).toMatchObject({ answers: FREE, asked: [] });
    expect(await relayed(s, "find")).toMatchObject(answer);
    expect(requests.splice(0)).toEqual(["mcp__parcels__find", "mcp_message"]);
    expect(await relayed(s, "weigh")).toMatchObject(answer);
    expect(requests).toEqual(["mcp_message"]);
    await settled();
  } finally {
    await s.close();
  }
});
