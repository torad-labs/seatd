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
