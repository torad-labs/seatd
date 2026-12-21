import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, AcpConnection, JsonRecord } from "./acp.types.ts";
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
 *   refuses is not acknowledged, the reply carries what `agy` said, and the session goes on at the level `agy` has.
 * - A model chosen while `agy` cannot be started at all is not acknowledged either, and the session keeps the model
 *   it had: the next message runs on that one.
 */

const REFUSED_CODE = -32_602;
const ARGON = "claude-antigravity--gem-4-argon";
const NEON = "claude-antigravity--gem-4-neon";
const SUCCESS = { response: { subtype: "success" } };
const NO_MAX = 'Thinking level "max" is not offered for this model';
const EFFORT_MEDIUM = { subtype: "apply_flag_settings", settings: { effortLevel: "medium" } };
const EFFORT_MAX = { subtype: "apply_flag_settings", settings: { effortLevel: "max" } };

/** Refuses the `max` thinking level, as a model that does not offer it does. */
function refusingMax(method: string, params: JsonRecord): typeof NO_MAX | undefined {
  if (
    method === "session/set_config_option" &&
    params.configId === "thought_level" &&
    params.value === "max"
  ) {
    return NO_MAX;
  }
  return undefined;
}

function userLine(uuid: string): JsonRecord {
  return { type: "user", uuid, message: { role: "user", content: "Say hello" } };
}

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

/** An `agy` to start, or the error its start fails with. */
type AgyStart = FakeAgy | Error;

/** The session's deps over the starts given, in order; the last one serves every later start. */
function startingInTurn(
  harness: SessionHarness,
  starts: readonly [AgyStart, ...AgyStart[]],
): SessionHarness["deps"] {
  let spawns = 0;
  return {
    ...harness.deps,
    startAgy: (): Promise<{ readonly connection: AcpConnection; readonly reason: string }> => {
      const start = starts[Math.min(spawns, starts.length - 1)];
      spawns += 1;
      if (start === undefined || start instanceof Error) {
        return Promise.reject(start ?? new Error("no agy to start"));
      }
      return Promise.resolve({ connection: start.connection, reason: "" });
    },
  };
}

/** Ends the `agy` now connected and waits until the session has told Desktop it lost it. */
async function endAgy(harness: SessionHarness, agy: FakeAgy): Promise<void> {
  agy.closeIncoming();
  await waitUntil(() =>
    harness.emitted.some((line) => stringField(line, "content")?.includes("closed unexpectedly") === true),
  );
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

test("a session at an effort the chosen model does not offer opens, takes the switch, runs, and is not asked for that effort again", async () => {
  const first = answeringAgy(refusingMax);
  const second = answeringAgy(refusingMax);
  const harness = createSessionHarness({ argv: [`--model=${ARGON}`, "--effort=max"], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  await endAgy(harness, first);
  stdin.push(userLine("u-2"));
  await waitUntil(() => turnResults(harness.emitted).length === 2);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(SUCCESS);
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  const settings = recordField(
    recordField(findControlReply(harness.emitted, "settings-1"), "response"),
    "response",
  );
  expect(recordField(settings, "effective")).toEqual({ model: ARGON });
  // agy has no Ultracode: settings say it is not in effect and cannot be turned on, so Desktop stops offering it.
  expect(recordField(settings, "applied")).toMatchObject({ ultracode: false, ultracodeAvailable: false });
  expect(turnResults(harness.emitted)).toEqual(["success", "success"]);
  expect(askedOf(first, "thought_level")).toEqual(["max"]);
  expect(askedOf(second, "thought_level")).toEqual([]);
});

test("a model and an effort chosen after an open failed start agy with them, and are accepted", async () => {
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
  stdin.push(controlLine("effort-1", EFFORT_MEDIUM));
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(SUCCESS);
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(agy, "model")).toEqual(["gemini-4-neon", "gemini-4-argon"]);
  expect(askedOf(agy, "thought_level")).toEqual(["medium"]);
});

test("an effort and a model chosen after agy ended while idle start agy with them, and are accepted", async () => {
  const first = answeringAgy(() => undefined);
  const second = answeringAgy(() => undefined);
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await endAgy(harness, first);
  stdin.push(controlLine("effort-1", EFFORT_MEDIUM));
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  const askedAtOpen = askedOf(second, "thought_level");
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(SUCCESS);
  expect(askedAtOpen).toEqual(["medium"]);
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(second, "model").at(-1)).toBe("gemini-4-argon");
});

test("a model chosen after agy ended while idle starts agy with it, and is accepted", async () => {
  const first = answeringAgy(() => undefined);
  const second = answeringAgy(() => undefined);
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await endAgy(harness, first);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(second, "model")).toEqual(["gemini-4-argon"]);
});

test("an effort agy refuses when it is started for it is not acknowledged, says what agy said, and the session still runs", async () => {
  const first = answeringAgy(() => undefined);
  const second = answeringAgy(refusingMax);
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await endAgy(harness, first);
  stdin.push(controlLine("effort-1", EFFORT_MAX));
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining(NO_MAX) },
  });
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(second, "thought_level")).toEqual(["max"]);
});

test("a model chosen while agy cannot be started is not acknowledged, and the next message runs on the model the session had", async () => {
  const first = answeringAgy(() => undefined);
  const later = answeringAgy(() => undefined);
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const starts = [first, new Error("agy could not be started"), later] as const;
  const running = runAcpSession(startingInTurn(harness, starts), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await endAgy(harness, first);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("agy could not be started") },
  });
  expect(turnResults(harness.emitted)).toEqual(["success"]);
  expect(askedOf(later, "model")).toEqual(["gemini-4-neon"]);
});
