import { expect, test } from "bun:test";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  findMcpRequestId,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { createFakeSubagentWatch, createFakeWakeupWatch } from "./_acp-fake-stores.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, SdkMessageForwarder } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import type { AgyNews } from "./agy-connection.types.ts";

/*
 * End-to-end pure session tests for `seatd-pipe --agy`, covering Outcomes 1 & 2:
 * 1. Subagent panes & background tasks: `invoke_subagent` -> backgrounded `Task` + `task_started`, stays active
 *    after spawn `completed`, streams discovered `task_progress` steps, and completes on wakeup sender or post-turn update.
 * 2. Desktop MCP tools: external `mcpServers` + top-level `sdkMcpServers` are registered for `agy` and relayed live.
 */

const MCP_TOOL_CALL_ID = 7;
const SUBAGENT_CONV_ID = "e4dc6e80-9057-4747-8077-a50771ba0b00";
const SPAWN_NAMED = `Created the following subagent:\n{"conversationId":"${SUBAGENT_CONV_ID}"}`;

function subagentCall(
  toolCallId: string,
  input: { readonly prompt: string; readonly role: string },
): AgyNews {
  return updateOf({
    sessionUpdate: "tool_call",
    toolCallId,
    name: "invoke_subagent",
    title: input.role,
    kind: "other",
    rawInput: wireObject([
      ["Prompt", input.prompt],
      ["Role", input.role],
      ["TypeName", "research"],
    ]),
  });
}

function subagentDone(toolCallId: string, text: string): AgyNews {
  return updateOf({ sessionUpdate: "tool_call_update", toolCallId, status: "completed", rawOutput: text });
}

function createDelegationAgy(): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      self.emit(subagentCall("sub-in-turn", { prompt: "Read pipe code", role: "Codebase Researcher" }));
      self.emit(subagentDone("sub-in-turn", SPAWN_NAMED));
      self.emit(subagentCall("sub-after-turn", { prompt: "Audit tests", role: "Test Auditor" }));
      await Promise.resolve();
      await Promise.resolve();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

async function runDelegationScenario(): Promise<{
  readonly harness: ReturnType<typeof createSessionHarness>;
  readonly resultsBeforePost: number;
  readonly isStoppedBeforeWakeup: boolean;
  readonly isStoppedAfterWakeup: boolean;
}> {
  const agy = createDelegationAgy();
  const subWatch = createFakeSubagentWatch();
  const wakeup = createFakeWakeupWatch();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    subagentWatch: subWatch.port,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Investigate" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  const resultsBeforePost = harness.emitted.filter((line) => line.type === "result").length;
  const isStoppedBeforeWakeup = subWatch.isStopped("sub-in-turn");
  subWatch.step("sub-in-turn", { summary: "Inspecting acp-turn.service.ts", toolCards: [] });
  wakeup.emit({
    kind: "wakeup_message",
    sender: SUBAGENT_CONV_ID,
    taskId: undefined,
    status: "completed",
    summary: "Found 3 files",
  });
  const isStoppedAfterWakeup = subWatch.isStopped("sub-in-turn");
  agy.emit(subagentDone("sub-after-turn", "Audit passed"));
  await waitUntil(() =>
    harness.emitted.some(
      (line) =>
        line.type === "system" &&
        line.subtype === "task_notification" &&
        stringField(line, "tool_use_id") === "sub-after-turn",
    ),
  );
  stdin.end();
  await running;
  return { harness, resultsBeforePost, isStoppedBeforeWakeup, isStoppedAfterWakeup };
}

function systemTaskFrame(fields: readonly (readonly [string, string | boolean])[]): JsonRecord {
  return wireObject([["type", "system"], ...fields]);
}

const OUTCOME_ONE_EXPECTED_FRAMES = [
  systemTaskFrame([
    ["subtype", "task_started"],
    ["tool_use_id", "sub-in-turn"],
    ["task_type", "local_agent"],
    ["description", "Codebase Researcher"],
    ["subagent_type", "research"],
    ["is_backgrounded", true],
  ]),
  systemTaskFrame([
    ["subtype", "task_progress"],
    ["tool_use_id", "sub-in-turn"],
    ["summary", "Inspecting acp-turn.service.ts"],
  ]),
  systemTaskFrame([
    ["subtype", "task_notification"],
    ["tool_use_id", "sub-in-turn"],
    ["status", "completed"],
    ["summary", "Found 3 files"],
  ]),
  systemTaskFrame([
    ["subtype", "task_notification"],
    ["tool_use_id", "sub-after-turn"],
    ["status", "completed"],
    ["summary", "Audit passed"],
  ]),
];

test("Outcome 1: keeps async invoke_subagent running past spawn return and completes on wakeup sender", async () => {
  const { harness, resultsBeforePost, isStoppedBeforeWakeup, isStoppedAfterWakeup } =
    await runDelegationScenario();
  expect(isStoppedBeforeWakeup).toBe(false);
  expect(isStoppedAfterWakeup).toBe(true);
  expect(JSON.stringify(harness.emitted)).not.toContain("invoke_subagent");
  for (const frame of OUTCOME_ONE_EXPECTED_FRAMES) {
    expect(harness.emitted).toContainEqual(expect.objectContaining(frame));
  }
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(resultsBeforePost);
  expect(harness.wasRemoved()).toBe(true);
});

function createMcpAgy(
  getForward: () => SdkMessageForwarder | undefined,
  onReply: (reply: JsonRecord | undefined) => void,
): FakeAgy {
  return createFakeAgy(async (method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    const forward: SdkMessageForwarder | undefined = getForward();
    if (method === "prompt" && forward !== undefined) {
      const pending: Promise<JsonRecord | undefined> = forward("ccd_session", {
        jsonrpc: "2.0",
        id: MCP_TOOL_CALL_ID,
        method: "tools/call",
        params: { name: "get_session_info", arguments: {} },
      });
      onReply(await pending);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

async function runMcpScenario(): Promise<{
  readonly registrations: SessionHarness["registrations"];
  readonly emitted: readonly JsonRecord[];
  readonly toolReply: JsonRecord | undefined;
  readonly mcpReply: JsonRecord;
}> {
  let sdkForward: SdkMessageForwarder | undefined;
  let toolReply: JsonRecord | undefined;
  const agy = createMcpAgy(
    () => sdkForward,
    (reply) => {
      toolReply = reply;
    },
  );
  const harness = createSessionHarness({
    argv: [
      "--stands-in-for=/home/user/.config/Claude/claude-code/2.1.330/abc/claude",
      "--model=claude-antigravity--gem-4-neon",
    ],
    agy,
    onBridgeForward: (forward: SdkMessageForwarder): void => {
      sdkForward = forward;
    },
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("ver-early", { subtype: "get_binary_version" }));
  stdin.push(controlLine("usage-early", { subtype: "get_usage", skipBehaviors: true }));
  stdin.push(
    controlLine("init-mcp", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_session"],
      mcpServers: wireObject([
        ["localStdio", { type: "stdio", command: "/bin/mcp", args: [], env: wireObject([["FOO", "bar"]]) }],
      ]),
    }),
  );
  stdin.push(controlLine("status-1", { subtype: "mcp_status" }));
  stdin.push({ type: "user", uuid: "u-mcp", message: { role: "user", content: "Use Desktop tool" } });
  await waitUntil(() => findMcpRequestId(harness.emitted) !== undefined);
  const mcpReply: JsonRecord = {
    jsonrpc: "2.0",
    id: MCP_TOOL_CALL_ID,
    result: { content: [{ type: "text", text: "ok" }] },
  };
  stdin.push({
    type: "control_response",
    response: wireObject([
      ["subtype", "success"],
      ["request_id", findMcpRequestId(harness.emitted)],
      ["response", wireObject([["mcp_response", mcpReply]])],
    ]),
  });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.push(controlLine("status-2", { subtype: "mcp_status" }));
  await waitUntil(() => findControlReply(harness.emitted, "status-2") !== undefined);
  stdin.end();
  await running;
  return { registrations: harness.registrations, emitted: harness.emitted, toolReply, mcpReply };
}

test("Outcome 2: registers external + sdkMcpServers for agy and relays sdk calls mid-turn", async () => {
  const { registrations, emitted, toolReply, mcpReply } = await runMcpScenario();
  expect(registrations.at(-1)).toEqual([
    { name: "localStdio", command: "/bin/mcp", args: [], env: [{ name: "FOO", value: "bar" }] },
    {
      name: "ccd_session",
      type: "http",
      url: "http://127.0.0.1:41000/mcp/ccd_session",
      headers: [{ name: "Authorization", value: "Bearer test-bridge-token" }],
    },
  ]);
  expect(findControlReply(emitted, "ver-early")).toMatchObject({
    type: "control_response",
    response: { subtype: "success", response: { version: "2.1.330" } },
  });
  expect(findControlReply(emitted, "usage-early")).toMatchObject({
    type: "control_response",
    response: {
      subtype: "success",
      response: {
        session: wireObject([["model_usage", {}]]),
      },
    },
  });
  expect(findControlReply(emitted, "init-mcp")).toMatchObject({
    type: "control_response",
    response: {
      subtype: "success",
      response: wireObject([
        ["claude_code_version", "2.1.330"],
        ["session_state", "idle"],
        ["mcp_servers_applied", true],
      ]),
    },
  });
  // agy connects a relayed server as its first turn starts.
  for (const [requestId, relayed] of [
    ["status-1", "pending"],
    ["status-2", "connected"],
  ] as const) {
    expect(findControlReply(emitted, requestId)).toMatchObject({
      type: "control_response",
      response: {
        subtype: "success",
        response: {
          mcpServers: [
            { name: "localStdio", status: "pending", error: "This chat has no connection evidence yet." },
            { name: "ccd_session", status: relayed },
          ],
        },
      },
    });
  }
  expect(toolReply).toEqual(mcpReply);
});
