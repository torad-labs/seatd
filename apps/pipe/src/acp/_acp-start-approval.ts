import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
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
  acpAnswer(): JsonRecord | undefined;
  /** How many of `agy`'s permission requests have been answered so far. */
  acpAnswerCount(): number;
  /** Ends the running turn; the next prompt `agy` is given stays open until this is called again. */
  endTurn(): void;
  call(input?: JsonRecord, options?: CallOptions): Promise<JsonRecord>;
  close(): Promise<void>;
}

/** A scripted `agy` whose `session/prompt` stays open until its turn ends, answering `respond` with `answer`. */
function agyThatAnswers(
  turnEnded: () => Promise<void>,
  onAnswer: (answer: JsonRecord) => void,
): ReturnType<typeof createFakeAgy> & { connection: { respond(_id: unknown, answer: JsonRecord): boolean } } {
  const fake = createFakeAgy(async (method) => {
    if (method === "session/prompt") {
      await turnEnded();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  return {
    ...fake,
    connection: {
      ...fake.connection,
      respond(_id: unknown, answer: JsonRecord): boolean {
        onAnswer(answer);
        return true;
      },
    },
  };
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

async function openWorld(
  mcpCallTimeoutMs?: number,
  servers: readonly string[] = [SERVER],
): Promise<ApprovalWorld> {
  let bridge: SdkBridgeHandle | undefined;
  const acpAnswers: JsonRecord[] = [];
  let turn = Promise.withResolvers<void>();
  const agy = agyThatAnswers(
    () => turn.promise,
    (answer) => {
      acpAnswers.push(answer);
    },
  );
  const harness = createSessionHarness({ agy, argv: ["--permission-mode=bypassPermissions"] });
  const { emitted } = harness;
  const stdin = createLineStream();
  const running = runAgyDesktop(
    {
      ...harness.deps,
      canSteerTurns: true,
      mcpCallTimeoutMs,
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
      sdkMcpServers: [...servers],
      sdkMcpServerManifests: manifestsOf(servers),
    }),
  );
  await waitUntil(() => findControlReply(emitted, "init") !== undefined && bridge !== undefined);
  if (bridge === undefined) {
    throw new Error("fixture did not start the bridge");
  }
  stdin.push({ type: "user", uuid: "parent", message: { role: "user", content: "Start a session" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"));
  const { urlPrefix, token } = bridge;
  return {
    agy,
    emitted,
    stdin,
    acpAnswer: (): JsonRecord | undefined => acpAnswers.at(-1),
    acpAnswerCount: (): number => acpAnswers.length,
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

/** Desktop's own line for a change nothing approved, as `ccd_settings` answered it. */
const CHANGE_REFUSAL =
  "No approval for this change reached the app (the card was dismissed or expired, or it approved a different change), so nothing changed.";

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
  ask: { readonly server?: string; readonly callId?: string; readonly requestId?: string } = {},
): void {
  const callId = ask.callId ?? "start-place";
  world.agy.emit({
    jsonrpc: "2.0",
    id: ask.requestId ?? `acp-${callId}`,
    method: "session/request_permission",
    params: {
      toolCall: {
        toolCallId: callId,
        name: "call_mcp_tool",
        rawInput: wireObject([
          ["ServerName", ask.server ?? SERVER],
          ["ToolName", "start_session"],
          ["Arguments", INPUT],
        ]),
      },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
    },
  });
}

export type { ApprovalWorld };
export {
  APPROVAL_REFUSAL,
  askAcpStart,
  CHANGE_REFUSAL,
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
