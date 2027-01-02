import { expect, test } from "bun:test";
import { ARGON, loseAgy, NEON } from "./_acp-adopt-helpers.ts";
import { askedOf, scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { ROSTER } from "./_acp-fake-connection.ts";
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

const NEON_WITH_MAX: typeof ROSTER = {
  ...ROSTER,
  models: ROSTER.models.map((model) => {
    if (model.id === "gemini-4-neon") {
      return { ...model, efforts: [...model.efforts, "max"] };
    }
    return model;
  }),
};

test("a session at an effort the chosen model does not offer opens, takes the switch, runs, and is not asked for that effort again", async () => {
  const first = scriptedAgy({ refuseEffort: refusingMax });
  const second = scriptedAgy();
  const harness = createSessionHarness({
    argv: [`--model=${ARGON}`, "--effort=max"],
    agy: first,
    roster: NEON_WITH_MAX,
  });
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
  expect(askedOf(second, "effort")).toEqual([]);
  // Only Neon offers max. Choose both while Argon is still finishing work.
  const pending: (() => void)[] = [];
  second.connection.atIdle = (apply: () => void): void => {
    pending.push(apply);
  };
  stdin.push(controlLine("model", { subtype: "set_model", model: NEON }));
  stdin.push(controlLine("effort", EFFORT_MAX));
  stdin.push(controlLine("while-busy", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "while-busy") !== undefined);
  const waiting = recordField(findControlReply(harness.emitted, "while-busy"), "response");
  expect(waiting?.response).toMatchObject({
    effective: { model: ARGON },
    pending: ["model Gemini 4 Neon", "effort max"],
  });
  expect(findControlReply(harness.emitted, "effort")).toBeUndefined();
  for (const apply of pending) {
    apply();
  }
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
  expect(findControlReply(harness.emitted, "effort")).toMatchObject(SUCCESS);
  expect(askedOf(second, "effort")).toEqual(["max"]);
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

test("an effort and a model, or a model alone, chosen after agy ended while idle start agy with them, and are accepted", async () => {
  for (const [efforts, models] of [
    [[EFFORT_MEDIUM], ["gemini-4-neon", "gemini-4-argon"]],
    [[], ["gemini-4-argon"]],
  ] as const) {
    const label = `${efforts.length} efforts chosen first`;
    const first = scriptedAgy();
    const second = scriptedAgy();
    const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
    const stdin = createLineStream();
    const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    await loseAgy(harness, first);
    for (const effort of efforts) {
      stdin.push(controlLine("effort-1", effort));
      await waitUntil(() => findControlReply(harness.emitted, "effort-1") !== undefined);
      expect(findControlReply(harness.emitted, "effort-1"), label).toMatchObject(SUCCESS);
    }
    const askedAtOpen = askedOf(second, "effort");
    stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
    await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
    stdin.push(userLine("u-1"));
    await waitUntil(() => turnResults(harness.emitted).length > 0);
    stdin.end();
    await running;

    expect(askedAtOpen, label).toEqual(efforts.map(({ settings }) => settings.effortLevel));
    expect(findControlReply(harness.emitted, "model-1"), label).toMatchObject(SUCCESS);
    expect(outcomesOf(harness.emitted), label).toEqual(["success"]);
    expect(askedOf(second, "model"), label).toEqual([...models]);
  }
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

test("an effort agy refuses as it starts, or a model chosen when it cannot start, is not acknowledged, and the next message runs on what the session had", async () => {
  const refusing = scriptedAgy({ refuseEffort: refusingMax });
  const later = scriptedAgy();
  const noAgy = new Error("agy could not be started");
  for (const { change, starts, why, ran, setting, asked } of [
    { change: EFFORT_MAX, starts: [refusing], why: NO_MAX, ran: refusing, setting: "effort", asked: ["max"] },
    {
      change: { subtype: "set_model", model: ARGON },
      starts: [noAgy, later],
      why: noAgy.message,
      ran: later,
      setting: "model",
      asked: ["gemini-4-neon"],
    },
  ] as const) {
    const first = scriptedAgy();
    const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
    const stdin = createLineStream();
    const running = runAcpSession(startingInTurn(harness, [first, ...starts]), stdin.iterable);

    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    await loseAgy(harness, first);
    stdin.push(controlLine("change-1", change));
    await waitUntil(() => findControlReply(harness.emitted, "change-1") !== undefined);
    stdin.push(userLine("u-1"));
    await waitUntil(() => turnResults(harness.emitted).length > 0);
    stdin.end();
    await running;

    expect(findControlReply(harness.emitted, "change-1"), setting).toMatchObject({
      response: { subtype: "error", error: expect.stringContaining(why) },
    });
    expect(outcomesOf(harness.emitted), setting).toEqual(["success"]);
    expect(askedOf(ran, setting), setting).toEqual([...asked]);
  }
});
