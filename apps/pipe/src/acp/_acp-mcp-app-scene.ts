import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { type Endpoint, endpointOf } from "./_acp-external-mcp-route.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  parsedRecord,
} from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { parseMcpShare } from "./acp-mcp-share.policy.ts";

/*
 * A Gemini session in Claude Desktop with one of Desktop's own MCP servers, whose tools have pages of their own, for
 * tests of what Desktop is shown of them. It runs on the route Desktop uses, over a fake `agy` that lists the server's
 * tools and calls them through the session's real loopback bridge.
 */

const URI = "ui://editor/view";
const TOOL: JsonRecord = {
  name: "show",
  ...wireObject([["_meta", { ui: { resourceUri: URI }, private: "not for status" }]]),
};
const MANIFEST: JsonRecord = { toolsListResult: { tools: [TOOL] } };
const LINK: JsonRecord = { uri: URI, name: "Preview", mimeType: "text/html;profile=mcp-app" };
const READ: JsonRecord = { subtype: "mcp_read_resource", serverName: "editor", uri: URI };
/** A server that lists its tools on two pages, each with a tool that has a page of its own. */
const SECOND_PAGE = "second-page";
const LATE_URI = "ui://editor/late";
const LATE_TOOL: JsonRecord = {
  name: "late",
  ...wireObject([["_meta", { ui: { resourceUri: LATE_URI } }]]),
};
const FIRST_OF_TWO: JsonRecord = { tools: [TOOL], nextCursor: SECOND_PAGE };

function pageAt(uri: string): JsonRecord {
  return { contents: [{ uri, mimeType: LINK.mimeType, text: "<main>Preview</main>" }] };
}

function isResult(frame: JsonRecord): boolean {
  return (
    frame.type === "user" && frame.isReplay !== true && Array.isArray(recordField(frame, "message")?.content)
  );
}

/** The one block of a call's result, as the model's conversation holds it. */
function blockOf(line: JsonRecord | undefined): JsonRecord | undefined {
  return arrayField(recordField(line, "message"), "content").find(isJsonRecord);
}

function resultOf(rpc: JsonRecord | undefined, called: JsonRecord | undefined): JsonRecord {
  const params = recordField(rpc, "params");
  if (rpc?.method === "resources/read") {
    return pageAt(stringField(params, "uri") ?? "");
  }
  if (rpc?.method === "tools/list") {
    if (params?.cursor === SECOND_PAGE) {
      return { tools: [LATE_TOOL] };
    }
    return FIRST_OF_TWO;
  }
  return (
    called ?? {
      content: [
        { type: "resource_link", ...LINK },
        { type: "text", text: rpc?.id },
      ],
      structuredContent: { value: rpc?.id },
    }
  );
}

/** Desktop's server answers `agy`: a call with `called`, or by default with the call's own id. */
function answer(frame: JsonRecord, called: JsonRecord | undefined): JsonRecord {
  const rpc = recordField(recordField(frame, "request"), "message");
  const reply = { jsonrpc: "2.0", id: rpc?.id, result: resultOf(rpc, called) };
  return {
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", frame.request_id],
      ["response", wireObject([["mcp_response", reply]])],
    ]),
  };
}

async function rpcAt(endpoint: Endpoint, rpc: JsonRecord): Promise<JsonRecord | undefined> {
  const response = await fetch(endpoint.url, {
    method: "POST",
    headers: { authorization: endpoint.authorization, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", ...rpc }),
  });
  return recordField(parsedRecord(await response.text()), "result");
}

/** `agy` lists every page of the server's tools. */
async function listAll(endpoint: Endpoint, cursor?: string): Promise<void> {
  const params = wireObject([["cursor", cursor]]);
  const page = await rpcAt(endpoint, { id: "list", method: "tools/list", params });
  const next = stringField(page, "nextCursor");
  if (next !== undefined) {
    await listAll(endpoint, next);
  }
}

interface SceneOptions {
  readonly isOff?: boolean;
  /** What Desktop says ahead of the server's tools; `null` when it says nothing. */
  readonly manifest?: JsonRecord | null;
  /** What the server answers a call. */
  readonly called?: JsonRecord;
}

interface Scene {
  ask(id: string, request: JsonRecord): Promise<JsonRecord | undefined>;
  emitted: readonly JsonRecord[];
  lines: readonly string[];
  begin(): Promise<void>;
  /** The person's turn ends. */
  finish(): Promise<void>;
  open(id: string, tool?: string): Promise<void>;
  close(id: string, text: string): void;
  call(id: string, tool?: string): Promise<void>;
  end(): Promise<void>;
}

function actions(
  agy: ReturnType<typeof createFakeAgy>,
  emitted: readonly JsonRecord[],
): Pick<Scene, "open" | "close"> {
  return {
    open: async (toolCallId: string, tool = "show"): Promise<void> => {
      agy.emit(
        updateOf({
          sessionUpdate: "tool_call",
          toolCallId,
          name: "call_mcp_tool",
          rawInput: wireObject([
            ["ServerName", "editor"],
            ["ToolName", tool],
            ["Arguments", '{"page":1}'],
          ]),
        }),
      );
      // Drawn, so the session has taken the call in before the server is asked.
      const shown = `"id":"${toolCallId}"`;
      await waitUntil(() => emitted.some((frame) => JSON.stringify(frame).includes(shown)));
    },
    close: (toolCallId: string, rawOutput: string): void =>
      agy.emit(updateOf({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput })),
  };
}

interface Desktop extends Pick<Scene, "ask" | "emitted" | "lines"> {
  say(text: string): void;
  /** Where `agy` finds the server, as last registered for it. */
  registered(): Endpoint;
  close(): Promise<void>;
}

/** Desktop on its own route to a session over `agy`, with one server of its own that answers as `options` say. */
async function openDesktop(
  agy: ReturnType<typeof createFakeAgy>,
  { isOff, manifest = MANIFEST, called }: SceneOptions,
): Promise<Desktop> {
  const harness = createSessionHarness({ argv: [], agy });
  const { emitted } = harness;
  const stdin = createLineStream();
  const { share } = parseMcpShare(JSON.stringify({ servers: { editor: { off: isOff === true } } }));
  const running = runAgyDesktop(
    {
      ...harness.deps,
      mcpShare: share,
      startSdkBridge: startSdkMcpBridge,
      writeLine: (frame: JsonRecord): void => {
        emitted.push(frame);
        if (recordField(frame, "request")?.subtype === "mcp_message") {
          stdin.push(answer(frame, called));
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
    ...(manifest !== null && { sdkMcpServerManifests: { editor: manifest } }),
  });
  return {
    ask,
    emitted,
    lines: harness.transcriptLines,
    say: (text: string): void => stdin.push({ type: "user", message: { role: "user", content: text } }),
    registered: (): Endpoint => endpointOf(harness.registrations.at(-1)),
    close: async (): Promise<void> => {
      stdin.end();
      await running;
    },
  };
}

async function scene(options: SceneOptions = {}): Promise<Scene> {
  const listed = Promise.withResolvers<void>();
  const turn = Promise.withResolvers<void>();
  // As the real `agy`: it connects the servers registered for it as its turn starts.
  const agy = createFakeAgy(async (method) => {
    if (method !== "prompt") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (options.isOff !== true) {
      await listAll(desktop.registered());
    }
    listed.resolve();
    await turn.promise;
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const desktop = await openDesktop(agy, options);
  const { ask, emitted, lines, say } = desktop;
  return {
    ask,
    emitted,
    lines,
    begin: async (): Promise<void> => {
      say("Show");
      await listed.promise;
    },
    finish: async (): Promise<void> => {
      turn.resolve();
      await waitUntil(() => emitted.some((frame) => frame.type === "result"));
    },
    ...actions(agy, emitted),
    call: async (id: string, tool = "show"): Promise<void> => {
      const params = { name: tool, arguments: { page: 1 } };
      await rpcAt(desktop.registered(), { id, method: "tools/call", params });
    },
    end: async (): Promise<void> => {
      turn.resolve();
      await desktop.close();
    },
  };
}

export { blockOf, FIRST_OF_TWO, isResult, LATE_URI, LINK, pageAt, READ, scene, URI };
