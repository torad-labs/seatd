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
import { recordField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * A model or effort change Desktop sends during a running `agy` turn takes effect then, as in a native session: it is
 * answered before the turn ends, not after it, and what the turn draws after a model switch carries the new model.
 */

test("set_model and an effort change sent mid-turn reach agy, are answered at once, and the rest of the turn is drawn as the new model", async () => {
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
  stdin.push(controlLine("model-1", { subtype: "set_model", model: "claude-antigravity--gem-4-argon" }));
  stdin.push(controlLine("effort-1", { subtype: "apply_flag_settings", settings: { effortLevel: "low" } }));
  await waitUntil(
    () =>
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
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  const replies = harness.emitted.filter((line) => line.type === "assistant");
  expect(replies.map((line) => recordField(line, "message")?.model)).toEqual([
    "claude-antigravity--gem-4-argon",
  ]);
  const options = agy.calls.filter((call) => call.method === "session/set_config_option");
  expect(options.map((call) => call.params.configId)).toContain("thought_level");
});
