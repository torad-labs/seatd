import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A model or effort change Desktop sends during a running `agy` turn takes effect then, as in a native session: it is
 * answered before the turn ends, not after it, and what the turn draws after a model switch carries the new model.
 */

const UNSUPPORTED_POLICY: { response: Record<string, unknown> } = {
  response: {
    ...wireObject([["error_code", "unsupported_request"]]),
    subtype: "error",
    error: expect.stringContaining("permissions"),
  },
};

test("a mixed write fails atomically mid-turn while independent model and effort changes take effect", async () => {
  const gate = Promise.withResolvers<AcpAnswer>();
  const agy = createFakeAgy(async (method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return await gate.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Long work" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/prompt"));
  const permissions = { allow: ["Edit"], additionalDirectories: ["/other"] };
  stdin.push(
    controlLine("mixed", { subtype: "apply_flag_settings", settings: { permissions, effortLevel: "max" } }),
  );
  stdin.push(controlLine("model-1", { subtype: "set_model", model: "claude-antigravity--gem-4-argon" }));
  stdin.push(controlLine("effort-1", { subtype: "apply_flag_settings", settings: { effortLevel: "low" } }));
  await waitUntil(
    () =>
      findControlReply(harness.emitted, "mixed") !== undefined &&
      findControlReply(harness.emitted, "model-1") !== undefined &&
      findControlReply(harness.emitted, "effort-1") !== undefined,
  );
  const isTurnOver = harness.emitted.some((line) => line.type === "result");
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Switched." } }),
  );
  gate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
  expect(isTurnOver).toBe(false);
  expect(findControlReply(harness.emitted, "mixed")).toMatchObject(UNSUPPORTED_POLICY);
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  const replies = harness.emitted.filter((line) => line.type === "assistant");
  expect(replies.map((line) => recordField(line, "message")?.model)).toEqual([
    "claude-antigravity--gem-4-argon",
  ]);
  const options = agy.calls.filter((call) => call.method === "session/set_config_option");
  const efforts = options.filter((call) => call.params.configId === "thought_level");
  expect(efforts.map((call) => call.params.value)).toEqual(["low"]);
});

test("a rule-only flag write before initialize is unsupported without changing the launch mode", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: { stopReason: "end_turn" } };
  });
  const harness = createSessionHarness({ argv: ["--permission-mode=plan"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  const permissions = { allow: ["Edit"], deny: ["Bash"], ask: ["Read"], defaultMode: "bypassPermissions" };
  stdin.push(controlLine("rules", { subtype: "apply_flag_settings", settings: { permissions } }));
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "first", message: { role: "user", content: "Hello" } });
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "rules")).toMatchObject(UNSUPPORTED_POLICY);
  expect(findControlReply(harness.emitted, "init")).toMatchObject({ response: { subtype: "success" } });
  expect(
    agy.calls.filter((call) => call.method === "session/set_mode").map((call) => call.params.modeId),
  ).toEqual(["plan"]);
  expect(harness.emitted.find((line) => line.type === "result")?.user_message_uuid).toBe("first");
});

test("a rejected initial configuration cannot be acknowledged by a later switch or settings read", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_config_option") {
      return { kind: "refused", code: -32_602, message: "unavailable model" };
    }
    return { kind: "result", result: {} };
  });
  const model = "claude-antigravity--unknown";
  const harness = createSessionHarness({ argv: [`--model=${model}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("start", { subtype: "initialize" }));
  stdin.push(controlLine("model", { subtype: "set_model", model }));
  stdin.push(controlLine("settings", { subtype: "get_settings" }));
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "model")).toMatchObject({ response: { subtype: "error" } });
  expect(findControlReply(harness.emitted, "settings")).toMatchObject({ response: { subtype: "error" } });
});

test("two switches interrupted by agent loss get separate decisions; settings reflect only the accepted one", async () => {
  const prompt = Promise.withResolvers<AcpAnswer>();
  const original = createFakeAgy((method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return prompt.promise;
    }
    if (method === "session/set_config_option" && params.value === "first") {
      // The channel's end answers every request it held, the prompt's too.
      prompt.resolve({ kind: "ended" });
      return { kind: "ended" };
    }
    return { kind: "result", result: {} };
  });
  const replacement = createFakeAgy((method, params) => {
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_config_option" && params.value === "second") {
      return { kind: "refused", code: -32_602, message: "second unavailable" };
    }
    return { kind: "result", result: {} };
  });
  const agents = [original, replacement];
  const harness = createSessionHarness({ argv: [], agy: original });
  const deps = {
    ...harness.deps,
    startAgy: () => Promise.resolve({ connection: agents.shift()?.connection, reason: "unavailable" }),
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push({ type: "user", message: { role: "user", content: "Begin" } });
  await waitUntil(() => original.calls.some((call) => call.method === "session/prompt"));
  stdin.push(controlLine("first", { subtype: "set_model", model: "claude-antigravity--first" }));
  stdin.push(controlLine("second", { subtype: "set_model", model: "claude-antigravity--second" }));
  await waitUntil(() => findControlReply(harness.emitted, "second") !== undefined);
  stdin.push(controlLine("settings", { subtype: "get_settings" }));
  prompt.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "first")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "second")).toMatchObject({ response: { subtype: "error" } });
  expect(findControlReply(harness.emitted, "settings")).toMatchObject({
    response: { response: { applied: { model: "claude-antigravity--first" } } },
  });
});
