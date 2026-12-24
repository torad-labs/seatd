import { expect, test } from "bun:test";
import { ARGON, loseAgy, NEON } from "./_acp-adopt-helpers.ts";
import { askedOf, scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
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
 * - An effort `agy` took and refuses only later, as it starts again for a message, is no longer the session's, and the
 *   person is told why.
 * - A model chosen while `agy` cannot be started at all is not acknowledged either, and the session keeps the model
 *   it had: the next message runs on that one.
 */

const SUCCESS = { response: { subtype: "success" } };
const NO_MAX = 'Thinking level "max" is not offered for this model';
const EFFORT_MEDIUM = { subtype: "apply_flag_settings", settings: { effortLevel: "medium" } };
const EFFORT_MAX = { subtype: "apply_flag_settings", settings: { effortLevel: "max" } };

/** Refuses the `max` level, as a model that does not offer it does. */
function refusingMax(effort: string): typeof NO_MAX | undefined {
  if (effort === "max") {
    return NO_MAX;
  }
  return undefined;
}

/** How each turn ended, in order. */
function outcomesOf(emitted: readonly JsonRecord[]): (string | undefined)[] {
  return turnResults(emitted).map((line) => stringField(line, "subtype"));
}

test("a session at an effort the chosen model does not offer opens, takes the switch, runs, and is not asked for that effort again", async () => {
  const first = scriptedAgy({ refuseEffort: refusingMax });
  const second = scriptedAgy({ refuseEffort: refusingMax });
  const harness = createSessionHarness({ argv: [`--model=${ARGON}`, "--effort=max"], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  await loseAgy(harness, first);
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
  expect(outcomesOf(harness.emitted)).toEqual(["success", "success"]);
  expect(askedOf(first, "effort")).toEqual(["max"]);
  expect(askedOf(second, "effort")).toEqual([]);
});

test("a model and an effort chosen after an open failed start agy with them, and are accepted", async () => {
  const agy = scriptedAgy({
    refuse: (_method: string, params: JsonRecord) => {
      if (params.model === "gemini-4-neon") {
        return "model gemini-4-neon is not available";
      }
    },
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
  expect(outcomesOf(harness.emitted)).toEqual(["success"]);
  expect(askedOf(agy, "model")).toEqual(["gemini-4-neon", "gemini-4-argon"]);
  expect(askedOf(agy, "effort")).toEqual(["medium"]);
});

test("an effort and a model chosen after agy ended while idle start agy with them, and are accepted", async () => {
  const first = scriptedAgy();
  const second = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("effort-1", EFFORT_MEDIUM));
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  const askedAtOpen = askedOf(second, "effort");
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(SUCCESS);
  expect(askedAtOpen).toEqual(["medium"]);
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  expect(outcomesOf(harness.emitted)).toEqual(["success"]);
  expect(askedOf(second, "model").at(-1)).toBe("gemini-4-argon");
});

test("a model chosen after agy ended while idle starts agy with it, and is accepted", async () => {
  const first = scriptedAgy();
  const second = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(SUCCESS);
  expect(outcomesOf(harness.emitted)).toEqual(["success"]);
  expect(askedOf(second, "model")).toEqual(["gemini-4-argon"]);
});

test("an effort agy refuses when it is started for it is not acknowledged, says what agy said, and the session still runs", async () => {
  const first = scriptedAgy();
  const second = scriptedAgy({ refuseEffort: refusingMax });
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("effort-1", EFFORT_MAX));
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining(NO_MAX) },
  });
  expect(outcomesOf(harness.emitted)).toEqual(["success"]);
  expect(askedOf(second, "effort")).toEqual(["max"]);
});

test("an effort agy took, and refuses only as it starts again for the next message, is dropped and the person told", async () => {
  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("effort-1", EFFORT_MEDIUM));
  await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
  const refusal = "gemini-4-neon runs at its usual effort today";
  agy.emit({ kind: "effort_refused", effort: "medium", message: refusal });
  const isTold = (line: JsonRecord): boolean => stringField(line, "content")?.includes(refusal) === true;
  await waitUntil(() => harness.emitted.some(isTold), "the person told");
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(SUCCESS);
  const settings = recordField(
    recordField(findControlReply(harness.emitted, "settings-1"), "response"),
    "response",
  );
  expect(recordField(settings, "effective")).toEqual({ model: NEON });
  expect(outcomesOf(harness.emitted)).toEqual(["success"]);
});

test("a model chosen while agy cannot be started is not acknowledged, and the next message runs on the model the session had", async () => {
  const first = scriptedAgy();
  const later = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const starts = [first, new Error("agy could not be started"), later] as const;
  const running = runAcpSession(startingInTurn(harness, starts), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length > 0);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("agy could not be started") },
  });
  expect(outcomesOf(harness.emitted)).toEqual(["success"]);
  expect(askedOf(later, "model")).toEqual(["gemini-4-neon"]);
});
