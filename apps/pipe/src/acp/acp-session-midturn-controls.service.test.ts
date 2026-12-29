import { expect, test } from "bun:test";
import { ARGON, loseAgy, refusedWith, settingsSaying } from "./_acp-adopt-helpers.ts";
import { askedOf, letSessionRun, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { UNOFFERED_MODEL } from "./_acp-model-config.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";
import { recordField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What Desktop sends during a running `agy` turn. Permissions hold at once. A model or effort `agy` takes as the turn
 * ends is answered once the turn's result is told, and what that turn draws keeps the name of the model that ran it.
 */

const UNSUPPORTED_POLICY: { response: Record<string, unknown> } = {
  response: {
    ...wireObject([["error_code", "unsupported_request"]]),
    subtype: "error",
    error: expect.stringContaining("permissions"),
  },
};

test("a model and an effort sent mid-turn are answered after it, and an effort agy has not is named within it", async () => {
  const gate = Promise.withResolvers<AgentAnswer>();
  const agy = createFakeAgy(async (method) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      return await gate.promise;
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Long work" } });
  await waitUntil(() => agy.calls.some((call) => call.method === "prompt"));
  const permissions = { allow: ["Edit"], additionalDirectories: ["/other"] };
  stdin.push(
    controlLine("mixed", { subtype: "apply_flag_settings", settings: { permissions, effortLevel: "max" } }),
  );
  stdin.push(controlLine("model-1", { subtype: "set_model", model: "claude-antigravity--gem-4-argon" }));
  stdin.push(controlLine("effort-1", { subtype: "apply_flag_settings", settings: { effortLevel: "low" } }));
  await waitUntil(
    () =>
      findControlReply(harness.emitted, "mixed") !== undefined &&
      agy.calls.filter((call) => call.method === "configure").length === 2,
  );
  const isAnswered = (id: string): boolean => findControlReply(harness.emitted, id) !== undefined;
  const early = [isAnswered("model-1"), isAnswered("effort-1")];
  const isTurnOver = harness.emitted.some((line) => line.type === "result");
  agy.emit(updateOf({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Switched." } }));
  gate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
  expect(isTurnOver).toBe(false);
  expect(early).toEqual([false, false]);
  expect(findControlReply(harness.emitted, "mixed")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  const replies = harness.emitted.filter((line) => line.type === "assistant");
  expect(replies.map((line) => recordField(line, "message")?.model)).toEqual([
    "claude-antigravity--gem-4-neon",
  ]);
  expect(askedOf(agy, "effort")).toEqual(["low"]);
  expect(harness.emitted.map((line) => line.content)).toContainEqual(
    expect.stringContaining("The effort was not changed to max"),
  );
});

test("a rule-only flag write before initialize is unsupported without changing the launch mode", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "open") {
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
  expect(agy.calls.find((call) => call.method === "prompt")?.params.isPlan).toBe(true);
  expect(harness.emitted.find((line) => line.type === "result")?.user_message_uuid).toBe("first");
});

test("a model refused at the first open is acknowledged by no later switch, and a settings read says why agy does not run", async () => {
  const agy = scriptedAgy({ refuse: () => "unavailable model" });
  const model = "claude-antigravity--unknown";
  const harness = createSessionHarness({ argv: [`--model=${model}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("start", { subtype: "initialize" }));
  stdin.push(controlLine("model", { subtype: "set_model", model }));
  stdin.push(controlLine("settings", { subtype: "get_settings" }));
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "model")).toMatchObject(refusedWith("unavailable model"));
  expect(findControlReply(harness.emitted, "settings")).toMatchObject(
    settingsSaying(model, "unavailable model"),
  );
});

test("two switches interrupted by agent loss get separate decisions; settings reflect only the accepted one", async () => {
  const prompt = Promise.withResolvers<AgentAnswer>();
  const original = createFakeAgy((method) => {
    if (method === "prompt") {
      return prompt.promise;
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const replacement = scriptedAgy();
  const harness = createSessionHarness({ argv: [], agy: original });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [original, replacement]), stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  stdin.push({ type: "user", message: { role: "user", content: "Begin" } });
  await waitUntil(() => original.calls.some((call) => call.method === "prompt"));
  await loseAgy(harness, original);
  stdin.push(controlLine("first", { subtype: "set_model", model: ARGON }));
  stdin.push(controlLine("second", { subtype: "set_model", model: UNOFFERED_MODEL }));
  await letSessionRun();
  prompt.resolve({ kind: "ended" });
  await waitUntil(() => findControlReply(harness.emitted, "second") !== undefined);
  stdin.push(controlLine("settings", { subtype: "get_settings" }));
  stdin.end();
  await running;
  expect(findControlReply(harness.emitted, "first")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "second")).toMatchObject(
    refusedWith("agy does not offer the model"),
  );
  expect(findControlReply(harness.emitted, "settings")).toMatchObject({
    response: { response: { applied: { model: ARGON } } },
  });
});
