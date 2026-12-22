import { expect, test } from "bun:test";
import { type Endpoint, endpointOf, requestAt } from "./_acp-external-mcp-route.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { parseMcpShare } from "./acp-mcp-share.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const URI = "ui://editor/view";
const TOOL: JsonRecord = {
  name: "show",
  ...wireObject([["_meta", { ui: { resourceUri: URI }, private: "not for status" }]]),
};
const MANIFEST: JsonRecord = { toolsListResult: { tools: [TOOL] } };
const LINK: JsonRecord = { uri: URI, name: "Preview", mimeType: "text/html;profile=mcp-app" };
const PAGE: JsonRecord = { contents: [{ uri: URI, mimeType: LINK.mimeType, text: "<main>Preview</main>" }] };
const READ: JsonRecord = { subtype: "mcp_read_resource", serverName: "editor", uri: URI };

function isResult(frame: JsonRecord): boolean {
  return (
    frame.type === "user" && frame.isReplay !== true && Array.isArray(recordField(frame, "message")?.content)
  );
}

function answer(frame: JsonRecord): JsonRecord {
  const rpc = recordField(recordField(frame, "request"), "message");
  let result: JsonRecord = PAGE;
  if (rpc?.method !== "resources/read") {
    result = {
      content: [
        { type: "resource_link", ...LINK },
        { type: "text", text: rpc?.id },
      ],
      structuredContent: { value: rpc?.id },
    };
  }
  const reply = { jsonrpc: "2.0", id: rpc?.id, result };
  return {
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", frame.request_id],
      ["response", wireObject([["mcp_response", reply]])],
    ]),
  };
}

async function call(endpoint: Endpoint, id: string): Promise<void> {
  const response = await fetch(endpoint.url, {
    method: "POST",
    headers: { authorization: endpoint.authorization, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name: "show", arguments: { page: 1 } },
    }),
  });
  await response.json();
}

interface Scene {
  ask(id: string, request: JsonRecord): Promise<JsonRecord | undefined>;
  emitted: readonly JsonRecord[];
  lines: readonly string[];
  begin(): Promise<void>;
  open(id: string): void;
  close(id: string, text: string): void;
  call(id: string): Promise<void>;
  end(): Promise<void>;
}

function actions(agy: ReturnType<typeof createFakeAgy>): Pick<Scene, "open" | "close"> {
  return {
    open: (toolCallId: string): void =>
      agy.emit(
        updateEnvelope({
          sessionUpdate: "tool_call",
          toolCallId,
          name: "call_mcp_tool",
          rawInput: wireObject([
            ["ServerName", "editor"],
            ["ToolName", "show"],
            ["Arguments", '{"page":1}'],
          ]),
        }),
      ),
    close: (toolCallId: string, rawOutput: string): void =>
      agy.emit(
        updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput }),
      ),
  };
}

async function scene(isOff = false): Promise<Scene> {
  let endpoint: Endpoint | undefined;
  const turn = Promise.withResolvers<void>();
  const agy = createFakeAgy(async (method, params) => {
    if (method === "session/new" && !isOff) {
      endpoint = endpointOf(params);
      await (await requestAt(endpoint, "tools/list")).json();
    }
    if (method === "session/prompt") {
      await turn.promise;
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const harness = createSessionHarness({ argv: [], agy });
  const { emitted } = harness;
  const stdin = createLineStream();
  const { share } = parseMcpShare(JSON.stringify({ servers: { editor: { off: isOff } } }));
  const running = runAcpSession(
    {
      ...harness.deps,
      mcpShare: share,
      startSdkBridge: startSdkMcpBridge,
      writeLine: (frame: JsonRecord): void => {
        emitted.push(frame);
        if (recordField(frame, "request")?.subtype === "mcp_message") {
          stdin.push(answer(frame));
        }
      },
    },
    stdin.iterable,
  );
  async function ask(id: string, request: JsonRecord): Promise<JsonRecord | undefined> {
    stdin.push(controlLine(id, request));
    await waitUntil(() => findControlReply(emitted, id) !== undefined);
    return recordField(findControlReply(emitted, id), "response");
  }
  await ask("init", {
    subtype: "initialize",
    sdkMcpServers: ["editor"],
    sdkMcpServerManifests: { editor: MANIFEST },
  });
  return {
    ask,
    emitted,
    lines: harness.transcriptLines,
    begin: async (): Promise<void> => {
      stdin.push({ type: "user", message: { role: "user", content: "Show" } });
      await waitUntil(() => agy.calls.some((entry) => entry.method === "session/prompt"));
    },
    ...actions(agy),
    call: (id: string): Promise<void> => {
      if (endpoint === undefined) {
        throw new Error("No loopback route");
      }
      return call(endpoint, id);
    },
    end: async (): Promise<void> => {
      turn.resolve();
      stdin.end();
      await running;
    },
  };
}

test("Desktop discovers only UI metadata, reads the declared view, and receives the original result live and on replay", async () => {
  const world = await scene();
  try {
    expect(world.emitted.find((frame) => frame.subtype === "init")?.capabilities).toEqual(
      expect.arrayContaining(["mcp_read_resource_v1", "mcp_tool_ui_meta_v1"]),
    );
    const status = await world.ask("status", { subtype: "mcp_status" });
    expect(status?.response).toMatchObject({
      mcpServers: [
        {
          name: "editor",
          status: "connected",
          tools: [{ name: "show", ...wireObject([["_meta", { ui: { resourceUri: URI } }]]) }],
        },
      ],
    });
    expect(JSON.stringify(status)).not.toContain("not for status");
    expect((await world.ask("page", READ))?.response).toEqual(PAGE);
    await world.begin();
    world.open("one");
    await world.call("first");
    world.close("one", "file:///agent-output");
    await waitUntil(() => world.emitted.some(isResult));
  } finally {
    await world.end();
  }
  const meta = { structuredContent: { value: "first" }, resourceLinks: [LINK] };
  const content = [
    { type: "text", text: "[Resource link: Preview] ui://editor/view" },
    { type: "text", text: "first" },
  ];
  const live = world.emitted.find(isResult);
  expect(live?.tool_use_result).toEqual({ content, ...meta });
  expect(live?.message).toMatchObject({
    content: [
      wireObject([
        ["tool_use_id", "one"],
        ["content", content],
      ]),
    ],
  });
  expect(world.lines.map(parsedRecord).find((line) => line?.mcpMeta)?.mcpMeta).toEqual(meta);
});

test("identical overlapping calls follow the matching result, not the order of arrival", async () => {
  const world = await scene();
  try {
    await world.begin();
    world.open("one");
    world.open("two");
    await world.call("first");
    await world.call("second");
    world.close("two", "second");
    world.close("one", "first");
    await waitUntil(() => world.emitted.filter(isResult).length === 2);
    expect(world.emitted.filter(isResult).map((frame) => frame.tool_use_result)).toMatchObject([
      { structuredContent: { value: "second" } },
      { structuredContent: { value: "first" } },
    ]);
  } finally {
    await world.end();
  }
});

test("an ambiguous app pair stays text-only and cannot supply the next invocation", async () => {
  const world = await scene();
  try {
    await world.begin();
    world.open("one");
    world.open("two");
    await world.call("first");
    await world.call("second");
    world.close("two", "file:///unknown");
    world.close("one", "file:///unknown");
    await waitUntil(() => world.emitted.filter(isResult).length === 2);
    expect(world.emitted.filter(isResult).map((frame) => frame.tool_use_result)).toEqual([
      undefined,
      undefined,
    ]);
    world.open("three");
    await world.call("next");
    world.close("three", "file:///next");
    await waitUntil(() => world.emitted.some((frame) => frame.tool_use_result !== undefined));
    expect(world.emitted.findLast(isResult)?.tool_use_result).toMatchObject({
      structuredContent: { value: "next" },
    });
  } finally {
    await world.end();
  }
});

test("a removed app cannot supply a stale result to the same name on its next route", async () => {
  const world = await scene();
  try {
    await world.begin();
    world.open("old");
    await world.call("old");
    await world.ask("remove", { subtype: "mcp_set_servers", servers: {} });
    await world.ask("add", {
      subtype: "mcp_set_servers",
      sdkMcpServers: ["editor"],
      sdkMcpServerManifests: { editor: MANIFEST },
    });
    world.close("old", "ordinary");
    await waitUntil(() => world.emitted.some(isResult));
    const frame = world.emitted.find(isResult);
    expect(frame?.tool_use_result).toBeUndefined();
    expect(frame?.message).toMatchObject({ content: [{ content: "ordinary" }] });
  } finally {
    await world.end();
  }
});

test.each([true, false])("an unavailable page is not forwarded (disabled: %s)", async (isOff) => {
  const world = await scene(isOff);
  try {
    expect((await world.ask("other", { ...READ, uri: "file:///private" }))?.subtype).toBe("error");
    expect((await world.ask("unknown", { ...READ, serverName: "unknown" }))?.subtype).toBe("error");
    if (!isOff) {
      await world.ask("remove", { subtype: "mcp_set_servers", servers: {} });
    }
    expect((await world.ask("removed", READ))?.subtype).toBe("error");
    expect(world.emitted.some((frame) => recordField(frame, "request")?.subtype === "mcp_message")).toBe(
      false,
    );
  } finally {
    await world.end();
  }
});
