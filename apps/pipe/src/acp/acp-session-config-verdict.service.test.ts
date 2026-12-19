import { expect, test } from "bun:test";
import { letSessionRun, scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What Desktop's model and effort pickers are told is what `agy` did with the change, at every point of the session:
 * - a change sent while `agy` opens (here an `agy` an MCP reconnect started, after the one before ended under it) is
 *   answered with what the `agy` that opens says to it, and a settings read after it names what that `agy` holds;
 *   when that open fails, the change starts the next `agy` with it, and is answered by that one;
 * - a model `agy` refuses is answered with `agy`'s own words, whether `agy` was running or was started for the change;
 * - a change sent after an `initialize` whose open failed with an error is not kept as a launch flag: `agy` is started
 *   for it, and the answer is what `agy` said;
 * - a change whose open throws after adopting `agy` closes that `agy`, restores the prior value, and agrees with
 *   session state;
 * - a permission mode refused during post-open resync carries `agy`'s own refusal words.
 */

const NEON = "claude-antigravity--gem-4-neon";
const ARGON = "claude-antigravity--gem-4-argon";
const NO_ARGON = "Model gemini-4-argon is not available to this account";
const NO_MAX = 'Thinking level "max" is not offered for model "Gemini 4 Neon"';
const TO_ARGON: JsonRecord = { subtype: "set_model", model: ARGON };
const TO_MAX: JsonRecord = { subtype: "apply_flag_settings", settings: { effortLevel: "max" } };
const STORE_LOCKED = "the session store is locked";
const NO_PLAN = "Plan mode is disabled for this workspace";
const RESYNC_BOOM = "mode resync transport failed";

/** Refuses the Argon model and the `max` level, in `agy`'s words. */
function refusingArgonAndMax(
  method: string,
  params: JsonRecord,
): typeof NO_ARGON | typeof NO_MAX | undefined {
  if (method !== "session/set_config_option") {
    return undefined;
  }
  if (params.configId === "model" && params.value === "gemini-4-argon") {
    return NO_ARGON;
  }
  if (params.configId === "thought_level" && params.value === "max") {
    return NO_MAX;
  }
  return undefined;
}

function refusedWith(words: string): JsonRecord {
  return { response: { subtype: "error", error: expect.stringContaining(words) } };
}

/** What a settings read said the session applied. */
function appliedOf(emitted: readonly JsonRecord[], requestId: string): JsonRecord | undefined {
  return recordField(
    recordField(recordField(findControlReply(emitted, requestId), "response"), "response"),
    "applied",
  );
}

test.each([
  ["model", TO_ARGON, NO_ARGON, "model", NEON],
  ["effort", TO_MAX, NO_MAX, "effort", undefined],
] as const)(
  "a change of %s sent while agy opens is answered with what the agy that opens says to it",
  async (...row) => {
    const [, request, words, field, held] = row;
    const opened = Promise.withResolvers<void>();
    const first = scriptedAgy();
    const second = scriptedAgy({ refuse: refusingArgonAndMax, openHeld: opened.promise });
    const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
    const stdin = createLineStream();
    const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    first.endAt("session/resume");
    stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect" }));
    await waitUntil(
      () => second.calls.some((call) => call.method === "session/resume"),
      "the next agy's open",
    );
    stdin.push(controlLine("change-1", request));
    await letSessionRun();
    opened.resolve();
    await waitUntil(() => findControlReply(harness.emitted, "change-1") !== undefined, "the change's answer");
    stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
    await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined, "the settings read");
    stdin.end();
    await running;

    expect(findControlReply(harness.emitted, "change-1")).toMatchObject(refusedWith(words));
    expect(stringField(appliedOf(harness.emitted, "settings-1"), field)).toBe(held);
  },
);

test.each([
  ["running", false],
  ["started for the change", true],
] as const)(
  "a model agy refuses while %s is answered with agy's own words",
  async (_stage, isStartedForIt) => {
    const first = scriptedAgy({ refuse: refusingArgonAndMax });
    const second = scriptedAgy({ refuse: refusingArgonAndMax });
    const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
    const stdin = createLineStream();
    const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    if (isStartedForIt) {
      first.closeIncoming();
      await waitUntil(
        () =>
          harness.emitted.some(
            (line) => stringField(line, "content")?.includes("closed unexpectedly") === true,
          ),
        "the session telling Desktop it lost agy",
      );
    }
    stdin.push(controlLine("model-1", TO_ARGON));
    await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the change's answer");
    stdin.end();
    await running;

    expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(NO_ARGON));
  },
);

test("a model chosen after an initialize whose open failed with an error starts agy for it, and says what agy said", async () => {
  const later = scriptedAgy({ refuse: refusingArgonAndMax });
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: later });
  const stdin = createLineStream();
  const starts = [new Error("the session record could not be written"), later] as const;
  const running = runAcpSession(startingInTurn(harness, starts), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("model-1", TO_ARGON));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the change's answer");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject({ response: { subtype: "error" } });
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(NO_ARGON));
});

test("a change sent while an open that then fails is in flight starts the next agy with it, and is answered by that one", async () => {
  const opened = Promise.withResolvers<void>();
  const first = scriptedAgy();
  const failing = scriptedAgy({
    refuse: (method: string): typeof STORE_LOCKED | undefined => {
      if (method === "session/new" || method === "session/resume") {
        return STORE_LOCKED;
      }
      return undefined;
    },
    openHeld: opened.promise,
  });
  const third = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, failing, third]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  first.endAt("session/resume");
  stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect" }));
  await waitUntil(
    () => failing.calls.some((call) => call.method === "session/resume"),
    "the next agy's open",
  );
  stdin.push(controlLine("model-1", TO_ARGON));
  await letSessionRun();
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the change's answer");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "reconnect-1")).toMatchObject(refusedWith(STORE_LOCKED));
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  expect(
    third.calls
      .filter((call) => call.method === "session/set_config_option" && call.params.configId === "model")
      .map((call) => call.params.value),
  ).toEqual(["gemini-4-argon"]);
});

/** An `agy` that holds its open, throws when mode resync asks for `plan`, and records whether it was closed. */
function throwingOnPlanResyncAgy(openHeld: Promise<void>): {
  readonly agy: ReturnType<typeof createFakeAgy>;
  isClosed(): boolean;
} {
  let closed = false;
  const raw = createFakeAgy(async (method, params): Promise<AcpAnswer> => {
    if (method === "session/new" || method === "session/resume") {
      await openHeld;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode" && params.modeId === "plan") {
      throw new Error(RESYNC_BOOM);
    }
    return { kind: "result", result: {} };
  });
  return {
    agy: {
      ...raw,
      connection: {
        ...raw.connection,
        close: (): void => {
          closed = true;
          raw.connection.close();
        },
      },
    },
    isClosed: (): boolean => closed,
  };
}

test("a change whose open throws after adopting agy closes that agy, restores the prior model, and agrees with session state", async () => {
  const opened = Promise.withResolvers<void>();
  const first = scriptedAgy();
  const second = throwingOnPlanResyncAgy(opened.promise);
  const third = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second.agy, third]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  first.closeIncoming();
  await waitUntil(
    () =>
      harness.emitted.some((line) => stringField(line, "content")?.includes("closed unexpectedly") === true),
    "the session telling Desktop it lost agy",
  );
  stdin.push(controlLine("model-1", TO_ARGON));
  await waitUntil(
    () => second.agy.calls.some((call) => call.method === "session/resume"),
    "the replacement agy's open",
  );
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined, "the mode change");
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the model failure");
  const wasClosedAtFailure = second.isClosed();
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined, "the settings read");
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length === 1, "the next turn on a fresh agy");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(RESYNC_BOOM));
  expect(wasClosedAtFailure).toBe(true);
  expect(findControlReply(harness.emitted, "settings-1")).toMatchObject(refusedWith(RESYNC_BOOM));
  expect(
    third.calls
      .filter((call) => call.method === "session/set_config_option" && call.params.configId === "model")
      .map((call) => call.params.value),
  ).toEqual(["gemini-4-neon"]);
});

test("a permission mode refused during post-open resync carries agy's own refusal words", async () => {
  const opened = Promise.withResolvers<void>();
  const first = scriptedAgy();
  const second = scriptedAgy({
    refuse: (method: string, params: JsonRecord): typeof NO_PLAN | undefined => {
      if (method === "session/set_mode" && params.modeId === "plan") {
        return NO_PLAN;
      }
      return undefined;
    },
    openHeld: opened.promise,
  });
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  first.endAt("session/resume");
  stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect" }));
  await waitUntil(() => second.calls.some((call) => call.method === "session/resume"), "the next agy's open");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined, "the mode change");
  opened.resolve();
  await waitUntil(
    () => findControlReply(harness.emitted, "reconnect-1") !== undefined,
    "the reconnect answer",
  );
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined, "the settings read");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "reconnect-1")).toMatchObject(refusedWith(NO_PLAN));
  expect(findControlReply(harness.emitted, "settings-1")).toMatchObject(refusedWith(NO_PLAN));
});
