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
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord, JsonValue, SdkMessageForwarder } from "./acp.types.ts";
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

test("refuses unknown incoming ACP requests immediately with -32601 so newer agy versions never block", async () => {
  const refused: { readonly id: JsonValue; readonly code: number; readonly message: string }[] = [];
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
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy: wrapped });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  agy.emit({ jsonrpc: "2.0", id: UNKNOWN_REQ_ID, method: "future/new_request", params: {} });
  await waitUntil(() => refused.length === 1);
  stdin.end();
  await running;

  expect(refused).toEqual([
    {
      id: UNKNOWN_REQ_ID,
      code: JSON_RPC_METHOD_NOT_FOUND,
      message: "Unsupported ACP request method: future/new_request",
    },
  ]);
});

test("times out hung SDK MCP forward calls, cancels Desktop request, and returns JSON-RPC -32603", async () => {
  let forward: SdkMessageForwarder | undefined;
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    onBridgeForward: (fn: SdkMessageForwarder): void => {
      forward = fn;
    },
  });
  const stdin = createLineStream();
  const running = runAcpSession({ ...harness.deps, mcpCallTimeoutMs: SHORT_MCP_TIMEOUT_MS }, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize", sdkMcpServers: ["ccd_turn"] }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined && forward !== undefined);
  const reply = await forward?.("ccd_turn", {
    jsonrpc: "2.0",
    id: MCP_RPC_ID,
    method: "tools/call",
    params: {},
  });
  const forwardedId = findMcpRequestId(harness.emitted);
  stdin.end();
  await running;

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

test("auto-revives dead agy once when session/prompt ends before any output and preserves guidance context", async () => {
  const firstPrompts: JsonRecord[] = [];
  const secondPrompts: JsonRecord[] = [];
  const firstAgy = createFakeAgy((method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      firstPrompts.push(params);
      return { kind: "ended" };
    }
    return { kind: "result", result: {} };
  });
  const secondAgy = createFakeAgy((method, params, self) => {
    if (method === "session/resume" || method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      secondPrompts.push(params);
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "revived" } }),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  let spawns = 0;
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: firstAgy,
    claudeMemory: [{ path: "/home/u/.claude/CLAUDE.md", type: "User", text: "Keep calm." }],
  });
  const deps = {
    ...harness.deps,
    startAgy: () => {
      spawns += 1;
      let target = secondAgy;
      if (spawns === 1) {
        target = firstAgy;
      }
      return Promise.resolve({ connection: target.connection, reason: "" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Hello" } });
  stdin.end();
  await running;

  expect(spawns).toBe(2);
  expect(firstPrompts).toHaveLength(1);
  expect(secondPrompts).toHaveLength(1);
  expect(JSON.stringify(secondPrompts[0])).toContain("Keep calm.");
  const results = harness.emitted.filter((line) => line.type === "result");
  expect(results).toHaveLength(1);
  expect(results[0]?.is_error).toBe(false);
});

test("auto-revives dead agy on set_model and preserves pre-open apply_flag_settings effort", async () => {
  let configCalls = 0;
  const firstAgy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_config_option") {
      configCalls += 1;
      if (configCalls > 2) {
        return { kind: "ended" };
      }
    }
    return { kind: "result", result: {} };
  });
  const secondAgy = createFakeAgy((method) => {
    if (method === "session/resume" || method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
  let spawns = 0;
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy: firstAgy });
  const deps = {
    ...harness.deps,
    startAgy: () => {
      spawns += 1;
      let target = secondAgy;
      if (spawns === 1) {
        target = firstAgy;
      }
      return Promise.resolve({ connection: target.connection, reason: "" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(
    controlLine("effort-pre", { subtype: "apply_flag_settings", settings: { effortLevel: "high" } }),
  );
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("model-1", { subtype: "set_model", model: "claude-antigravity--gem-4-argon" }));
  stdin.end();
  await running;

  expect(spawns).toBe(2);
  expect(findControlReply(harness.emitted, "effort-pre")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  expect(secondAgy.calls).toContainEqual({
    method: "session/set_config_option",
    params: { sessionId: "agy-sess-1", configId: "thought_level", value: "high" },
  });
  expect(secondAgy.calls).toContainEqual({
    method: "session/set_config_option",
    params: { sessionId: "agy-sess-1", configId: "model", value: "gemini-4-argon" },
  });
});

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
