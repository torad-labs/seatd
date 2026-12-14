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
import type { JsonRecord, SdkBridgeHandle, SdkBridgeOptions } from "./acp.types.ts";
import { isJsonRecord, recordField, wireObject } from "./acp-json.policy.ts";
import { startSdkMcpBridge } from "./acp-mcp-bridge.adapter.ts";
import { runAcpSession } from "./acp-session.service.ts";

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

interface ApprovalWorld {
  readonly agy: FakeAgy;
  readonly emitted: readonly JsonRecord[];
  readonly stdin: ReturnType<typeof createLineStream>;
  acpAnswer(): JsonRecord | undefined;
  call(input?: JsonRecord): Promise<JsonRecord>;
  close(): Promise<void>;
}

async function openWorld(mcpCallTimeoutMs?: number): Promise<ApprovalWorld> {
  let bridge: SdkBridgeHandle | undefined;
  let acpAnswer: JsonRecord | undefined;
  const turn = Promise.withResolvers<void>();
  const fake = createFakeAgy(async (method) => {
    if (method === "session/prompt") {
      await turn.promise;
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const agy = {
    ...fake,
    connection: {
      ...fake.connection,
      respond(_id: unknown, answer: JsonRecord): boolean {
        acpAnswer = answer;
        return true;
      },
    },
  };
  const harness = createSessionHarness({ agy, argv: ["--permission-mode=bypassPermissions"] });
  const { emitted } = harness;
  const stdin = createLineStream();
  const running = runAcpSession(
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
  stdin.push(controlLine("init", { subtype: "initialize", sdkMcpServers: [SERVER] }));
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
    acpAnswer: (): JsonRecord | undefined => acpAnswer,
    async close(): Promise<void> {
      turn.resolve();
      stdin.end();
      await running;
    },
    call: (input: JsonRecord = INPUT): Promise<JsonRecord> => callStart({ urlPrefix, token }, input),
  };
}

async function callStart(
  bridge: Pick<SdkBridgeHandle, "urlPrefix" | "token">,
  input: JsonRecord,
): Promise<JsonRecord> {
  const { urlPrefix, token } = bridge;
  const response = await fetch(`${urlPrefix}/${SERVER}`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name: "start_session", arguments: input },
    }),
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

export type { ApprovalWorld };
export { completeMcp, INPUT, OK_RESULT, openWorld, reply, requests, SERVER };
