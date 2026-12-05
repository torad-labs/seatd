import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Desktop's permission mode and effort as `agy` honors them: a mode `agy` has is set as `agy`'s own, a mode it
 * refuses is answered as refused, `bypassPermissions` is the bridge's to allow, and so is an effort level `agy`
 * refuses.
 */

function permissionRequest(id: number, toolCallId: string, kind: string): JsonRecord {
  return {
    jsonrpc: "2.0",
    id,
    method: "session/request_permission",
    params: {
      sessionId: ROSTER_SESSION_ID,
      toolCall: { toolCallId, kind, title: toolCallId, rawInput: {} },
      options: [
        { optionId: "allow", kind: "allow_once", name: "Allow" },
        { optionId: "reject", kind: "reject_once", name: "Reject" },
      ],
    },
  };
}

function permissionAsks(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .map((line) => recordField(line, "request"))
    .filter((request) => stringField(request, "subtype") === "can_use_tool")
    .map((request) => stringField(request, "tool_use_id") ?? "");
}

test("Desktop's permission modes become agy's own modes, at launch and when Desktop changes them", async () => {
  let harnessEmitted: JsonRecord[] = [];
  const agy = createFakeAgy(async (method, params, fake) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode" && params.modeId === "dont-exist") {
      return { kind: "refused", code: -32_602, message: "no such mode" };
    }
    if (method === "session/prompt") {
      fake.emit(permissionRequest(1, "run-1", "execute"));
      await waitUntil(() => permissionAsks(harnessEmitted).length > 0);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon", "--permission-mode=acceptEdits"],
    agy,
  });
  harnessEmitted = harness.emitted;
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined);
  stdin.push(controlLine("mode-2", { subtype: "set_permission_mode", mode: "dontExist" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  stdin.end();
  await running;
  const modes = agy.calls
    .filter((call) => call.method === "session/set_mode")
    .map((call) => call.params.modeId);
  expect(modes).toEqual(["accept-edits", "plan", "dont-exist"]);
  expect(findControlReply(harness.emitted, "mode-1")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "mode-2")).toMatchObject({
    response: { subtype: "error", error: "set_permission_mode: agy did not take mode dont-exist" },
  });
  expect(permissionAsks(harness.emitted)).toEqual(["run-1"]);
});

test("bypassPermissions, which has no agy mode, keeps agy in its default mode and is the bridge's to allow", async () => {
  const agy = createFakeAgy(async (method, _params, fake) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      fake.emit(permissionRequest(1, "run-1", "execute"));
      await Bun.sleep(1);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "bypassPermissions" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run it" } });
  stdin.end();
  await running;
  const modes = agy.calls
    .filter((call) => call.method === "session/set_mode")
    .map((call) => call.params.modeId);
  expect(modes.length).toBeGreaterThan(0);
  expect(modes.every((mode) => mode === "default")).toBe(true);
  expect(permissionAsks(harness.emitted)).toEqual([]);
});

test("an effort level agy refuses is answered to Desktop as refused, not as applied", async () => {
  const agy = createFakeAgy((method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_config_option" && params.configId === "thought_level") {
      return { kind: "refused", code: -32_602, message: "thought_level max is not offered for this model" };
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("effort-1", { subtype: "apply_flag_settings", settings: { effortLevel: "max" } }));
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("thought_level max is not offered") },
  });
});
