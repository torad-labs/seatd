import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  findMcpRequestId,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { countedWakeup } from "./_acp-interaction-edges.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonValue, SdkMessageForwarder } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Self-healing tests for `seatd-pipe --acp`: unknown incoming ACP requests refused with -32601, bounded SDK MCP
 * forward timeouts, manifest rollback on refused MCP refresh, transparent dead-`agy` auto-revival for prompts,
 * controls (`set_model`, `apply_flag_settings`, `set_permission_mode`), and MCP operations (`mcp_set_servers`,
 * `mcp_reconnect`, re-`initialize`).
 */

const JSON_RPC_METHOD_NOT_FOUND = -32_601;
const JSON_RPC_INTERNAL_ERROR = -32_603;
const SHORT_MCP_TIMEOUT_MS = 25;
const UNKNOWN_REQ_ID = 77;
const MCP_RPC_ID = 19;

test("a hung MCP forward does not block ACP refusals and times out with a Desktop cancel", async () => {
  const refused: { readonly id: JsonValue; readonly code: number; readonly message: string }[] = [];
  let forward: SdkMessageForwarder | undefined;
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const baseConnection = agy.connection;
  const wrapped: FakeAgy = {
    ...agy,
    connection: {
      ...baseConnection,
      refuse: (id: JsonValue, options: { readonly code: number; readonly message: string }): boolean => {
        refused.push({ id, code: options.code, message: options.message });
        return baseConnection.refuse(id, options);
      },
    },
  };
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: wrapped,
    onBridgeForward: (fn: SdkMessageForwarder): void => {
      forward = fn;
    },
  });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, mcpCallTimeoutMs: SHORT_MCP_TIMEOUT_MS }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_turn"] }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined && forward !== undefined);
  const pending = forward?.("ccd_turn", {
    jsonrpc: "2.0",
    id: MCP_RPC_ID,
    method: "tools/call",
    params: {},
  });
  agy.emit({ jsonrpc: "2.0", id: UNKNOWN_REQ_ID, method: "future/new_request", params: {} });
  await waitUntil(() => refused.length === 1);
  const reply = await pending;
  const forwardedId = findMcpRequestId(harness.emitted);
  stdin.end();
  await running;

  expect(refused).toEqual([
    {
      id: UNKNOWN_REQ_ID,
      code: JSON_RPC_METHOD_NOT_FOUND,
      message: "Unsupported ACP request method: future/new_request",
    },
  ]);
  expect(reply).toMatchObject({
    jsonrpc: "2.0",
    id: MCP_RPC_ID,
    error: { code: JSON_RPC_INTERNAL_ERROR, message: expect.stringContaining("timed out") },
  });
  expect(harness.emitted).toContainEqual(
    wireObject([
      ["type", "control_cancel_request"],
      ["request_id", forwardedId],
    ]),
  );
});

function recoveringAgent(failure: "prompt" | "model" | "none"): ReturnType<typeof createFakeAgy> {
  return createFakeAgy((method, params, self) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (failure === "model" && method === "session/set_config_option" && params.value === "gemini-4-argon") {
      return { kind: "ended" };
    }
    if (method === "session/prompt") {
      if (failure === "prompt") {
        return { kind: "ended" };
      }
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "revived" } }),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

test("revival retries the unanswered prompt with its guidance, then restores model and effort on a second exit", async () => {
  const first = recoveringAgent("prompt");
  const retry = recoveringAgent("model");
  const replacement = recoveringAgent("none");
  const connections = [first.connection, retry.connection, replacement.connection];
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: first,
    claudeMemory: [{ path: "/home/u/.claude/CLAUDE.md", type: "User", text: "Keep calm." }],
  });
  const deps = {
    ...harness.deps,
    startAgy: () => Promise.resolve({ connection: connections.shift(), reason: "no more children" }),
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(
    controlLine("effort-pre", { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }),
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.push(controlLine("model-1", { subtype: "set_model", model: "claude-antigravity--gem-4-argon" }));
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "effort-pre")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  const prompts = first.calls.filter((call) => call.method === "session/prompt");
  expect(prompts).toHaveLength(1);
  const retried = retry.calls.filter((call) => call.method === "session/prompt");
  expect(retried).toHaveLength(1);
  expect(JSON.stringify(retried[0]?.params.prompt)).toContain("Keep calm.");
  expect(JSON.stringify(retried[0]?.params.prompt)).toContain("Hello");
  expect(replacement.calls.some((call) => call.method === "session/prompt")).toBe(false);
  const results = harness.emitted.filter((line) => line.type === "result");
  expect(results.map((line) => line.is_error)).toEqual([false]);
  expect(replacement.calls).toContainEqual({
    method: "session/set_config_option",
    params: { sessionId: "agy-sess-1", configId: "thought_level", value: "high" },
  });
  expect(replacement.calls).toContainEqual({
    method: "session/set_config_option",
    params: { sessionId: "agy-sess-1", configId: "model", value: "gemini-4-argon" },
  });
});

for (const subtype of ["mcp_reconnect", "mcp_set_servers"]) {
  test(`a closed agent cannot acknowledge ${subtype} while its final transcript is held`, async () => {
    const prompt = Promise.withResolvers<AcpAnswer>();
    const resume = Promise.withResolvers<AcpAnswer>();
    const agy = createFakeAgy((method) => {
      if (method === "session/new") {
        return { kind: "result", result: ROSTER_RESULT };
      }
      if (method === "session/prompt") {
        return prompt.promise;
      }
      if (method === "session/resume") {
        return resume.promise;
      }
      return { kind: "result", result: {} };
    });
    const { wakeup, looks } = countedWakeup();
    const harness = createSessionHarness({ argv: [], agy, wakeupWatch: wakeup.port });
    let isFirst = true;
    const stdin = createLineStream();
    const running = runAcpSession(
      {
        ...harness.deps,
        startAgy: () => {
          if (isFirst) {
            isFirst = false;
            return Promise.resolve({ connection: agy.connection, reason: "" });
          }
          return Promise.resolve({ connection: undefined, reason: "replacement unavailable" });
        },
      },
      stdin.iterable,
    );
    stdin.push({ type: "user", uuid: "open", seatdInbox: true, message: { role: "user", content: "start" } });
    await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"));
    stdin.push(controlLine("refresh", { subtype, sdkMcpServers: ["qnew"], serverName: "qnew" }));
    await waitUntil(() => agy.calls.some((call) => call.method === "session/resume"));
    const release = wakeup.holdLooks();
    const before = looks();
    agy.closeIncoming();
    prompt.resolve({ kind: "ended" });
    resume.resolve({ kind: "ended" });
    await waitUntil(() => looks() > before, "the dying agent's final poll");
    release();
    await waitUntil(() => findControlReply(harness.emitted, "refresh") !== undefined);
    stdin.end();
    await running;
    expect(findControlReply(harness.emitted, "refresh")).toMatchObject({
      response: { subtype: "error", error: expect.stringContaining("replacement unavailable") },
    });
  });
}

test("rolls back manifests on refused mcp_set_servers and returns error when revival fails on ended reconnect", async () => {
  let resumeBehavior: AcpAnswer = { kind: "refused", code: JSON_RPC_INTERNAL_ERROR, message: "nope" };
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/resume") {
      return resumeBehavior;
    }
    return { kind: "result", result: {} };
  });
  let spawns = 0;
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const deps = {
    ...harness.deps,
    startAgy: () => {
      spawns += 1;
      if (spawns === 1) {
        return Promise.resolve({ connection: agy.connection, reason: "" });
      }
      return Promise.resolve({ connection: undefined, reason: "agy binary unavailable" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["qdesk"],
      sdkMcpServerManifests: wireObject([["qdesk", { toolsListResult: { tools: [{ name: "keep_me" }] } }]]),
    }),
  );
  stdin.push(controlLine("set-refuse", { subtype: "mcp_set_servers", sdkMcpServers: ["qnew"] }));
  await waitUntil(() => findControlReply(harness.emitted, "set-refuse") !== undefined);
  stdin.push(controlLine("status-after-refuse", { subtype: "mcp_status" }));
  await waitUntil(() => findControlReply(harness.emitted, "status-after-refuse") !== undefined);
  resumeBehavior = { kind: "ended" };
  stdin.push(controlLine("rec-dead", { subtype: "mcp_reconnect", serverName: "qdesk" }));
  await waitUntil(() => findControlReply(harness.emitted, "rec-dead") !== undefined);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "set-refuse")).toMatchObject({ response: { subtype: "error" } });
  const statusBody = recordField(
    recordField(findControlReply(harness.emitted, "status-after-refuse"), "response"),
    "response",
  );
  expect(JSON.stringify(statusBody)).toContain("keep_me");
  const recReply = findControlReply(harness.emitted, "rec-dead");
  expect(stringField(recordField(recReply, "response"), "subtype")).toBe("error");
});
