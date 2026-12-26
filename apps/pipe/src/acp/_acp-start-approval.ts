import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { asksThePerson, DESKTOP_HOOKS, type HookAnswer, playHook } from "./_acp-desktop-hook.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import {
  type AgentReply,
  askOf,
  createFakeAgy,
  type FakeAgy,
  ROSTER_RESULT,
} from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, JsonValue, SdkBridgeHandle, SdkBridgeOptions } from "./acp.types.ts";
import { isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";

const SERVER = "ccd_session";
const INPUT = { cwd: "/elsewhere", initiation: "user_asked", prompt: "Prepare the isolated checkout." };
const OK_RESULT = { content: [{ type: "text", text: "Started." }] };

function requests(emitted: readonly JsonRecord[], subtype: string): readonly JsonRecord[] {
  return emitted.filter((line) => recordField(line, "request")?.subtype === subtype);
}

function reply(request: JsonRecord | undefined, body: JsonRecord): JsonRecord {
  return {
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", request?.request_id],
      ["response", body],
    ]),
  };
}

/** How one bridge call differs from a plain `start_session` on Desktop's own server. */
interface CallOptions {
  readonly server?: string;
  readonly tool?: string;
  readonly meta?: JsonRecord;
  /** Aborting it hangs the call up, as `agy` does when it stops waiting. */
  readonly signal?: AbortSignal;
}

interface ApprovalWorld {
  readonly agy: FakeAgy;
  readonly emitted: readonly JsonRecord[];
  readonly stdin: ReturnType<typeof createLineStream>;
  /** What `agy` was last told of a call it waited on. */
  driverAnswer(): AgentReply | undefined;
  /** How many of `agy`'s calls were answered so far. */
  driverAnswerCount(): number;
  /** Ends the running turn; the next prompt `agy` is given stays open until this is called again. */
  endTurn(): void;
  call(input?: JsonRecord, options?: CallOptions): Promise<JsonRecord>;
  close(): Promise<void>;
}

/** An `agy` whose turn stays open until `turnEnded` settles. */
function agyWorkingUntil(turnEnded: () => Promise<void>): FakeAgy {
  return createFakeAgy(async (method) => {
    if (method === "prompt") {
      await turnEnded();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
}

/** The pre-captured manifests Desktop sends at `initialize`, one per SDK server. */
function manifestsOf(servers: readonly string[]): Record<string, JsonValue> {
  const manifests: Record<string, JsonValue> = {};
  for (const name of servers) {
    manifests[name] = {
      initializeResult: {
        protocolVersion: "2024-11-05",
        capabilities: {},
        serverInfo: { name, version: "1" },
      },
      toolsListResult: { tools: [] },
    };
  }
  return manifests;
}

async function openWorld({
  mcpCallTimeoutMs,
  servers = [SERVER],
  mode = "bypassPermissions",
  hook = asksThePerson,
  hooks = DESKTOP_HOOKS,
}: {
  readonly mcpCallTimeoutMs?: number;
  readonly servers?: readonly string[];
  readonly mode?: string;
  /** Desktop's answer to its hook; `asksThePerson` unless a test says otherwise, and never when it answers nothing. */
  readonly hook?: HookAnswer | "silent";
  /** The hooks Desktop registers. */
  readonly hooks?: JsonRecord;
} = {}): Promise<ApprovalWorld> {
  let bridge: SdkBridgeHandle | undefined;
  let turn = Promise.withResolvers<void>();
  const agy = agyWorkingUntil(() => turn.promise);
  const harness = createSessionHarness({ agy, argv: [`--permission-mode=${mode}`] });
  const { emitted } = harness;
  const stdin = createLineStream();
  const running = runAgyDesktop(
    {
      ...harness.deps,
      mcpCallTimeoutMs,
      writeLine: (line: JsonRecord): void => {
        harness.deps.writeLine(line);
        if (hook !== "silent") {
          playHook(stdin, line, hook);
        }
      },
      async startSdkBridge(options: SdkBridgeOptions): Promise<SdkBridgeHandle> {
        bridge = await startSdkMcpBridge(options);
        return bridge;
      },
    },
    stdin.iterable,
  );
  stdin.push(
    controlLine("init", {
      subtype: "initialize",
      hooks,
      sdkMcpServers: [...servers],
      sdkMcpServerManifests: manifestsOf(servers),
    }),
  );
  await waitUntil(() => findControlReply(emitted, "init") !== undefined && bridge !== undefined);
  if (bridge === undefined) {
    throw new Error("fixture did not start the bridge");
  }
  stdin.push({ type: "user", uuid: "parent", message: { role: "user", content: "Start a session" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "prompt"));
  const { urlPrefix, token } = bridge;
  return {
    agy,
    emitted,
    stdin,
    driverAnswer: (): AgentReply | undefined => agy.replies.at(-1),
    driverAnswerCount: (): number => agy.replies.length,
    endTurn: (): void => {
      const ended = turn;
      turn = Promise.withResolvers<void>();
      ended.resolve();
    },
    async close(): Promise<void> {
      turn.resolve();
      stdin.end();
      await running;
    },
    call: (input: JsonRecord = INPUT, options: CallOptions = {}): Promise<JsonRecord> =>
      callStart({ urlPrefix, token }, input, options),
  };
}

async function callStart(
  bridge: Pick<SdkBridgeHandle, "urlPrefix" | "token">,
  input: JsonRecord,
  options: CallOptions,
): Promise<JsonRecord> {
  const server = options.server ?? SERVER;
  const tool = options.tool ?? "start_session";
  const { urlPrefix, token } = bridge;
  let params: JsonRecord = { name: tool, arguments: input };
  if (options.meta !== undefined) {
    params = { name: tool, arguments: input, _meta: options.meta };
  }
  const response = await fetch(`${urlPrefix}/${server}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params,
    }),
    signal: options.signal ?? null,
  });
  const body: unknown = await response.json();
  if (!isJsonRecord(body)) {
    throw new Error("expected a JSON-RPC response object");
  }
  return body;
}

function completeMcp(world: ApprovalWorld, request: JsonRecord | undefined): void {
  const message = recordField(recordField(request, "request"), "message");
  const answer = { jsonrpc: "2.0", id: message?.id ?? 1, result: OK_RESULT };
  world.stdin.push(reply(request, wireObject([["mcp_response", answer]])));
}

const APPROVAL_REFUSAL =
  "The app did not get the user's approval for this place (its approval step did not run for this call). Nothing started.";

/** Answers a forwarded MCP call as Desktop does when nothing approved it. */
function refuseMcp(world: ApprovalWorld, request: JsonRecord | undefined, text = APPROVAL_REFUSAL): void {
  const message = recordField(recordField(request, "request"), "message");
  const answer = {
    jsonrpc: "2.0",
    id: message?.id ?? 1,
    result: { isError: true, content: [{ type: "text", text }] },
  };
  world.stdin.push(reply(request, wireObject([["mcp_response", answer]])));
}

function callMetaOf(request: JsonRecord | undefined): JsonRecord | undefined {
  return recordField(recordField(recordField(recordField(request, "request"), "message"), "params"), "_meta");
}

function toolUseIdOf(request: JsonRecord | undefined): string {
  return stringField(recordField(request, "request"), "tool_use_id") ?? "";
}

/** `agy` asks leave to call `start_session` with `INPUT`, as its call `callId`, on the server it names `server`. */
function askAcpStart(
  world: ApprovalWorld,
  ask: { readonly server?: string; readonly callId?: string } = {},
): void {
  const callId = ask.callId ?? "start-place";
  world.agy.emit(
    askOf({
      toolCallId: callId,
      name: "call_mcp_tool",
      rawInput: wireObject([
        ["ServerName", ask.server ?? SERVER],
        ["ToolName", "start_session"],
        ["Arguments", INPUT],
      ]),
    }),
  );
}

export type { ApprovalWorld };
export {
  APPROVAL_REFUSAL,
  askAcpStart,
  callMetaOf,
  completeMcp,
  INPUT,
  OK_RESULT,
  openWorld,
  refuseMcp,
  reply,
  requests,
  SERVER,
  toolUseIdOf,
};
