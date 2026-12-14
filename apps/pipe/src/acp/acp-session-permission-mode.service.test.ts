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
import { arrayField, recordField, stringField, wireObject } from "./acp-json.policy.ts";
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
  expect(permissionAsks(harness.emitted)).toEqual([]);
  expect(harness.emitted).toContainEqual(
    expect.objectContaining(
      wireObject([
        ["type", "result"],
        ["user_message_uuid", "u-1"],
        ["is_error", true],
      ]),
    ),
  );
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

test("a following Desktop turn waits for its mode, and a turn without a change keeps that mode", async () => {
  const applyPlan = Promise.withResolvers<void>();
  let mode = "";
  const received: { mode: string; text: unknown }[] = [];
  const agy = createFakeAgy(async (method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode") {
      if (params.modeId === "plan") {
        await applyPlan.promise;
      }
      mode = stringField(params, "modeId") ?? "";
    }
    if (method === "session/prompt") {
      received.push({ mode, text: arrayField(params, "prompt").at(-1) });
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--permission-mode=acceptEdits"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "first", message: { role: "user", content: "First" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.push(controlLine("restrict", { subtype: "set_permission_mode", mode: "plan" }));
  const side = "<side-sessions-event>Child finished</side-sessions-event>";
  const ci = "<ci-monitor-event>Build failed</ci-monitor-event>";
  stdin.push({ type: "user", uuid: "second", message: { role: "user", content: side } });
  stdin.push(controlLine("ping", { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(harness.emitted, "ping") !== undefined);
  applyPlan.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "restrict") !== undefined);
  stdin.push({
    type: "user",
    uuid: "third",
    message: { role: "user", content: [{ type: "text", text: ci }] },
  });
  stdin.end();
  await running;
  expect(received).toEqual([
    { mode: "accept-edits", text: { type: "text", text: "First" } },
    { mode: "plan", text: { type: "text", text: side } },
    { mode: "plan", text: { type: "text", text: ci } },
  ]);
  expect(
    harness.emitted.filter((line) => line.type === "result").map((line) => line.user_message_uuid),
  ).toEqual(["first", "second", "third"]);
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

function gatedModeSession(): {
  agy: ReturnType<typeof createFakeAgy>;
  gate: PromiseWithResolvers<void>;
  received: [string, unknown][];
} {
  const gate = Promise.withResolvers<void>();
  const received: [string, unknown][] = [];
  let mode = "";
  const agy = createFakeAgy(async (method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode") {
      if (params.modeId === "plan") {
        await gate.promise;
      }
      if (params.modeId === "auto") {
        return { kind: "refused", code: -32_602, message: "unavailable" };
      }
      mode = stringField(params, "modeId") ?? "";
    }
    if (method === "session/prompt") {
      received.push([mode, arrayField(params, "prompt").at(-1)]);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  return { agy, gate, received };
}

test("interleaved mode controls cannot overtake a turn or reopen a refused one", async () => {
  const { agy, gate, received } = gatedModeSession();
  const harness = createSessionHarness({ argv: ["--permission-mode=bypassPermissions"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  const set = (id: string): void => stdin.push(controlLine(id, { subtype: "set_permission_mode", mode: id }));
  const send = (uuid: string): void =>
    stdin.push({ type: "user", uuid, message: { role: "user", content: uuid } });
  set("plan");
  send("first");
  set("default");
  send("second");
  set("auto");
  send("blocked");
  stdin.push(controlLine("ping", { subtype: "get_binary_version" }));
  await waitUntil(() => findControlReply(harness.emitted, "ping") !== undefined);
  gate.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "auto") !== undefined);
  send("still-blocked");
  set("dontAsk");
  set("acceptEdits");
  send("last");
  stdin.end();
  await running;
  expect(received).toEqual([
    ["plan", { type: "text", text: "first" }],
    ["default", { type: "text", text: "second" }],
    ["accept-edits", { type: "text", text: "last" }],
  ]);
  const results = harness.emitted.filter((line) => line.type === "result");
  expect(results.map((line) => [line.user_message_uuid, line.is_error])).toEqual([
    ["first", false],
    ["second", false],
    ["blocked", true],
    ["still-blocked", true],
    ["last", false],
  ]);
});
