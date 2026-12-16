import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Switching a Desktop session to an `agy` model, as the person at the model picker sees it. The launcher starts this
 * session with the effort the session had, then sends the model the person chose.
 * - An effort the chosen model does not offer (a session at `max` switched to a model with no `max`) does not stop
 *   `agy` from opening: the switch is accepted, the session stops reporting the level `agy` did not take, and the
 *   next message runs.
 * - A model or effort chosen while no `agy` is connected (its last open failed, or it ended while idle) starts `agy`
 *   with it: the change is accepted when `agy` opens with it, and the next message runs on it. An effort that `agy`
 *   refuses is not acknowledged, and the session goes on at the level `agy` has.
 */

const REFUSED_CODE = -32_602;
const ARGON = "claude-antigravity--gem-4-argon";
const NEON = "claude-antigravity--gem-4-neon";
const SUCCESS = { response: { subtype: "success" } };

/** An `agy` that answers a prompt with one line of text and ends the turn; `refuse` names what it does not take. */
function answeringAgy(refuse: (method: string, params: JsonRecord) => string | undefined): FakeAgy {
  return createFakeAgy((method, params, self): AcpAnswer => {
    const refusal = refuse(method, params);
    if (refusal !== undefined) {
      return { kind: "refused", code: REFUSED_CODE, message: refusal };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(
        updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Hello." } }),
      );
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

/** What `agy` was asked to set for one option, in order. */
function askedOf(agy: FakeAgy, configId: string): unknown[] {
  return agy.calls
    .filter((call) => call.method === "session/set_config_option" && call.params.configId === configId)
    .map((call) => call.params.value);
}

function turnResults(emitted: readonly JsonRecord[]): (string | undefined)[] {
  return emitted.filter((line) => line.type === "result").map((line) => stringField(line, "subtype"));
}

test("a session at an effort the chosen model does not offer still opens, takes the switch and runs its next message", async () => {
  const agy = answeringAgy((method, params) => {
    if (
      method === "session/set_config_option" &&
      params.configId === "thought_level" &&
      params.value === "max"
    ) {
      return 'Thinking level "max" is not offered for model "Gemini 4 Argon"';
    }
  });
  const harness = createSessionHarness({ argv: [`--model=${ARGON}`, "--effort=max"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Say hello" } });
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(SUCCESS);
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  const settings = recordField(
    recordField(findControlReply(harness.emitted, "settings-1"), "response"),
    "response",
  );
  expect(recordField(settings, "effective")).toEqual({ model: ARGON });
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(agy, "thought_level")).toEqual(["max"]);
});

test("a model and an effort chosen after an open failed are accepted, and the next message starts agy with them", async () => {
  const agy = answeringAgy((method, params) => {
    if (method === "session/set_config_option" && params.value === "gemini-4-neon") {
      return "model gemini-4-neon is not available";
    }
  });
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  stdin.push(
    controlLine("effort-1", { subtype: "apply_flag_settings", settings: { effortLevel: "medium" } }),
  );
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Say hello" } });
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(SUCCESS);
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(agy, "model")).toEqual(["gemini-4-neon", "gemini-4-argon"]);
  expect(askedOf(agy, "thought_level")).toEqual(["medium"]);
});

test("a model and an effort chosen after agy ended while idle are accepted, and the next message starts agy with them", async () => {
  const first = answeringAgy(() => undefined);
  const second = answeringAgy(() => undefined);
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  let spawns = 0;
  const deps = {
    ...harness.deps,
    startAgy: () => {
      spawns += 1;
      let target = second;
      if (spawns === 1) {
        target = first;
      }
      return Promise.resolve({ connection: target.connection, reason: "" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  first.closeIncoming();
  await waitUntil(() =>
    harness.emitted.some((line) => stringField(line, "content")?.includes("closed unexpectedly") === true),
  );
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  stdin.push(
    controlLine("effort-1", { subtype: "apply_flag_settings", settings: { effortLevel: "medium" } }),
  );
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Say hello" } });
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(SUCCESS);
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(second, "model")).toEqual(["gemini-4-argon"]);
  expect(askedOf(second, "thought_level")).toEqual(["medium"]);
});

test("an effort agy refuses when it is started for it is not acknowledged, and the session still runs", async () => {
  const first = answeringAgy(() => undefined);
  const second = answeringAgy((method, params) => {
    if (method === "session/set_config_option" && params.value === "max") {
      return 'Thinking level "max" is not offered for model "Gemini 4 Neon"';
    }
  });
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  let spawns = 0;
  const deps = {
    ...harness.deps,
    startAgy: () => {
      spawns += 1;
      let target = second;
      if (spawns === 1) {
        target = first;
      }
      return Promise.resolve({ connection: target.connection, reason: "" });
    },
  };
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  first.closeIncoming();
  await waitUntil(() =>
    harness.emitted.some((line) => stringField(line, "content")?.includes("closed unexpectedly") === true),
  );
  stdin.push(controlLine("effort-1", { subtype: "apply_flag_settings", settings: { effortLevel: "max" } }));
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Say hello" } });
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("effort max") },
  });
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(second, "thought_level")).toEqual(["max"]);
});
