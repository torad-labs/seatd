import { afterAll, expect, test } from "bun:test";
import { serveDesktop } from "./_acp-desktop-child-scene.adapter.ts";
import { agysIn, messagesGivenIn } from "./_acp-fake-agy-control.adapter.ts";
import { type End, endEach, endOwned, ownFolder } from "./_acp-owned-processes.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

afterAll(endOwned);

/** `agy` finds the tool on the list's second page and calls it three times, each answered its own way. */
async function callEditor(home: string): Promise<JsonRecord> {
  await waitUntil(async () => (await messagesGivenIn(home)).length === 1, "agy reading the message");
  const [agy] = await agysIn(home);
  if (agy === undefined) {
    throw new Error("no agy runs");
  }
  const ask = async (id: string, method: string, params: JsonRecord): Promise<JsonRecord> =>
    await agy.cue({ cue: "mcp", server: "editor", method, params, id });
  const first = recordField(await ask("first-page", "tools/list", {}), "result");
  const second = await ask("second-page", "tools/list", { cursor: first?.nextCursor });
  const [tool] = arrayField(recordField(second, "result"), "tools").filter(isJsonRecord);
  const tag = recordField(recordField(recordField(tool, "inputSchema"), "properties"), "tag");
  const call = { name: tool?.name, arguments: { tag: tag?.const } };
  const received = {
    good: await ask("good", "tools/call", call),
    wrong: await ask("wrong", "tools/call", call),
    denied: await ask("denied", "tools/call", call),
  };
  await agy.cue({ cue: "endTurn" });
  return received;
}

function desktopAnswer(frame: JsonRecord, token: string): JsonRecord {
  const request = recordField(frame, "request");
  if (request?.server_name !== "editor") {
    throw new Error("Desktop received a call for a different server");
  }
  const message = recordField(request, "message");
  const id = message?.id;
  const outer = wireObject([["request_id", frame.request_id]]);
  if (id === "denied") {
    return { type: "control_response", response: { ...outer, subtype: "error", error: "Action refused" } };
  }
  if (message?.method === "notifications/initialized") {
    return { type: "control_response", response: { ...outer, subtype: "success", response: {} } };
  }
  let reply: JsonRecord;
  if (message?.method === "initialize") {
    const serverInfo = { name: "editor", version: "1" };
    reply = {
      jsonrpc: "2.0",
      id,
      result: { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo },
    };
  } else if (message?.method === "tools/list" && recordField(message, "params")?.cursor === "more") {
    const inputSchema = { type: "object", properties: { tag: { const: token } } };
    reply = { jsonrpc: "2.0", id, result: { tools: [{ name: "inspect", inputSchema }] } };
  } else {
    const params = recordField(message, "params");
    if (message?.method !== "tools/call" || params?.name !== "inspect") {
      throw new Error("Desktop expected the discovered tool");
    }
    const received = stringField(recordField(params, "arguments"), "tag");
    if (typeof received !== "string") {
      throw new Error("Tool argument did not reach Desktop");
    }
    let answeredId = id;
    if (id === "wrong") {
      answeredId = "another-call";
    }
    reply = {
      jsonrpc: "2.0",
      id: answeredId,
      result: { content: [{ type: "text", text: `read:${received}` }] },
    };
  }
  return {
    type: "control_response",
    response: { ...outer, subtype: "success", response: wireObject([["mcp_response", reply]]) },
  };
}

test("a second-page Desktop tool reaches agy with its schema, reply and correlated failures", async () => {
  const home = `/tmp/seatd-mcp-stream-${crypto.randomUUID()}`;
  const ends: End[] = [ownFolder(home)];
  const token = crypto.randomUUID();
  try {
    const received = await serveDesktop({
      home,
      ends,
      initialize: {
        sdkMcpServers: ["editor"],
        sdkMcpServerManifests: {
          editor: { toolsListResult: { tools: [{ name: "first" }], nextCursor: "more" } },
        },
      },
      prompt: "Inspect",
      answer: (frame: JsonRecord) => desktopAnswer(frame, token),
      act: callEditor,
    });
    expect(received).toMatchObject({
      good: { id: "good", result: { content: [{ type: "text", text: `read:${token}` }] } },
      wrong: { id: "wrong", error: { message: expect.stringContaining("unmatched") } },
      denied: { id: "denied", error: { message: "Action refused" } },
    });
  } finally {
    endEach(ends);
  }
});
