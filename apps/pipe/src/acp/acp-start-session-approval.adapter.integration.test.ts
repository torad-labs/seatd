import { expect, test } from "bun:test";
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
  call(input?: typeof INPUT): Promise<JsonRecord>;
  close(): Promise<void>;
}

async function openWorld(): Promise<ApprovalWorld> {
  let bridge: SdkBridgeHandle | undefined;
  let acpAnswer: JsonRecord | undefined;
  const fake = createFakeAgy(() => ({ kind: "result", result: ROSTER_RESULT }));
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
  const { urlPrefix, token } = bridge;
  return {
    agy,
    emitted,
    stdin,
    acpAnswer: (): JsonRecord | undefined => acpAnswer,
    async close(): Promise<void> {
      stdin.end();
      await running;
    },
    async call(input = INPUT): Promise<JsonRecord> {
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
    },
  };
}

function askAcp(world: ApprovalWorld): void {
  world.agy.emit({
    jsonrpc: "2.0",
    id: "acp-place",
    method: "session/request_permission",
    params: {
      toolCall: {
        toolCallId: "start-place",
        name: "call_mcp_tool",
        rawInput: wireObject([
          ["ServerName", SERVER],
          ["ToolName", "start_session"],
          ["Arguments", INPUT],
        ]),
      },
      options: [{ optionId: "allow", kind: "allow_once", name: "Allow" }],
    },
  });
}

function completeMcp(world: ApprovalWorld, request: JsonRecord | undefined): void {
  const message = recordField(recordField(request, "request"), "message");
  const answer = { jsonrpc: "2.0", id: message?.id ?? 1, result: OK_RESULT };
  world.stdin.push(reply(request, wireObject([["mcp_response", answer]])));
}

test("a direct loopback session launch waits for Desktop and never forwards a refused place", async () => {
  const started = await openWorld();
  try {
    const calling = started.call();
    await waitUntil(
      () =>
        requests(started.emitted, "can_use_tool").length + requests(started.emitted, "mcp_message").length >
        0,
    );
    const [approval] = requests(started.emitted, "can_use_tool");
    const [forwarded] = requests(started.emitted, "mcp_message");
    // Release either path before asserting so an unexpected MCP forward cannot hold the fixture open.
    if (forwarded === undefined) {
      started.stdin.push(reply(approval, { behavior: "deny", message: "No" }));
    } else {
      completeMcp(started, forwarded);
    }
    expect(await calling).toMatchObject({ result: { isError: true } });
    expect(recordField(approval, "request")).toMatchObject(
      wireObject([
        ["tool_name", "mcp__ccd_session__start_session"],
        ["input", INPUT],
        ["mcp_server", { name: SERVER, source: "sdk" }],
        ["server_policy_ask_only", true],
      ]),
    );
    expect(recordField(approval, "request")).not.toHaveProperty("ask_only_false_cause");
    expect(forwarded).toBeUndefined();
  } finally {
    await started.close();
  }
});

test("a matching Desktop approval is consumed once by the corresponding MCP launch", async () => {
  const started = await openWorld();
  try {
    askAcp(started);
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
    const acpRequest = recordField(requests(started.emitted, "can_use_tool")[0], "request");
    expect(acpRequest).toMatchObject(
      wireObject([
        ["tool_name", "mcp__ccd_session__start_session"],
        ["mcp_server", { name: SERVER, source: "sdk" }],
        ["server_policy_ask_only", true],
      ]),
    );
    expect(acpRequest).not.toHaveProperty("ask_only_false_cause");
    started.stdin.push(
      reply(requests(started.emitted, "can_use_tool")[0], { behavior: "allow", updatedInput: INPUT }),
    );
    await waitUntil(() => started.acpAnswer() !== undefined);
    const first = started.call();
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
    expect(requests(started.emitted, "can_use_tool")).toHaveLength(1);
    completeMcp(started, requests(started.emitted, "mcp_message")[0]);
    expect(await first).toMatchObject({ result: OK_RESULT });
    const repeated = started.call();
    await waitUntil(
      () =>
        requests(started.emitted, "can_use_tool").length + requests(started.emitted, "mcp_message").length >
        2,
    );
    const [, forwarded] = requests(started.emitted, "mcp_message");
    if (forwarded === undefined) {
      started.stdin.push(
        reply(requests(started.emitted, "can_use_tool")[1], { behavior: "deny", message: "No" }),
      );
    } else {
      completeMcp(started, forwarded);
    }
    expect(await repeated).toMatchObject({ result: { isError: true } });
    expect(requests(started.emitted, "mcp_message")).toHaveLength(1);
  } finally {
    await started.close();
  }
});

test("a new approval can authorize a loopback launch that produced no ACP permission question", async () => {
  const started = await openWorld();
  try {
    const calling = started.call();
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
    started.stdin.push(reply(requests(started.emitted, "can_use_tool")[0], { behavior: "allow" }));
    await waitUntil(() => requests(started.emitted, "mcp_message").length === 1);
    completeMcp(started, requests(started.emitted, "mcp_message")[0]);
    expect(await calling).toMatchObject({ result: OK_RESULT });
  } finally {
    await started.close();
  }
});

test("interrupt withdraws the pending place prompt and a late allow cannot start that session", async () => {
  const started = await openWorld();
  try {
    const calling = started.call();
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 1);
    const [approval] = requests(started.emitted, "can_use_tool");
    started.stdin.push(controlLine("stop-place", { subtype: "interrupt" }));
    expect(await calling).toMatchObject({ result: { isError: true } });
    expect(started.emitted).toContainEqual(
      wireObject([
        ["type", "control_cancel_request"],
        ["request_id", approval?.request_id],
      ]),
    );
    started.stdin.push(reply(approval, { behavior: "allow", updatedInput: INPUT }));
    const next = started.call();
    await waitUntil(() => requests(started.emitted, "can_use_tool").length === 2);
    started.stdin.push(reply(requests(started.emitted, "can_use_tool")[1], { behavior: "deny" }));
    expect(await next).toMatchObject({ result: { isError: true } });
    expect(requests(started.emitted, "mcp_message")).toHaveLength(0);
  } finally {
    await started.close();
  }
});
