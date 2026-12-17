import { expect, test } from "bun:test";
import { letSessionRun, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What Desktop's model and effort pickers are told is what `agy` did with the change, at every point of the session:
 * - a change sent while `agy` opens (here an `agy` an MCP reconnect started, after the one before ended under it) is
 *   answered with what the `agy` that opens says to it, and a settings read after it names what that `agy` holds;
 *   when that open fails, the change starts the next `agy` with it, and is answered by that one;
 * - a model `agy` refuses is answered with `agy`'s own words, whether `agy` was running or was started for the change;
 * - a change sent after an `initialize` whose open failed with an error is not kept as a launch flag: `agy` is started
 *   for it, and the answer is what `agy` said.
 */

const NEON = "claude-antigravity--gem-4-neon";
const ARGON = "claude-antigravity--gem-4-argon";
const NO_ARGON = "Model gemini-4-argon is not available to this account";
const NO_MAX = 'Thinking level "max" is not offered for model "Gemini 4 Neon"';
const TO_ARGON: JsonRecord = { subtype: "set_model", model: ARGON };
const TO_MAX: JsonRecord = { subtype: "apply_flag_settings", settings: { effortLevel: "max" } };
const STORE_LOCKED = "the session store is locked";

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
