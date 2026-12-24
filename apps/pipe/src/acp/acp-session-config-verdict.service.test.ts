import { expect, test } from "bun:test";
import { ADOPTION_BOOM, ARGON, adoptingDeps, loseAgy, NEON, refusedWith } from "./_acp-adopt-helpers.ts";
import {
  askedOf,
  letSessionRun,
  scriptedAgy,
  startingInTurn,
  turnResults,
  userLine,
} from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import type { FakeAgy } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What Desktop's model and effort pickers are told is what `agy` did with the change, at every point of the session:
 * - a change sent while `agy` opens (here an `agy` an MCP reconnect started, after the one before was lost) is
 *   answered with what the `agy` that opens says to it, and a settings read after it names what that `agy` holds;
 *   when that open fails, the change starts the next `agy` with it, and is answered by that one;
 * - a model `agy` refuses is answered with `agy`'s own words, whether `agy` was running or was started for the change;
 * - a model or a level that is not on `agy`'s list is refused at once, naming what is;
 * - a change sent after an `initialize` whose open failed with an error is not kept as a launch flag: `agy` is started
 *   for it, and the answer is what `agy` said;
 * - a change whose open throws after adopting `agy` closes that `agy`, restores the prior value, and agrees with
 *   session state.
 */

const NO_ARGON = "Model gemini-4-argon is not available to this account";
const NO_LOW = "agy changes its effort only by starting again, which would end its background work";
const TO_ARGON: JsonRecord = { subtype: "set_model", model: ARGON };
const TO_LOW: JsonRecord = { subtype: "apply_flag_settings", settings: { effortLevel: "low" } };
const STORE_LOCKED = "the session store is locked";

/** Refuses the Argon model and the `low` level, in `agy`'s words. */
function refusingArgonAndLow(
  _method: string,
  params: JsonRecord,
): typeof NO_ARGON | typeof NO_LOW | undefined {
  if (params.model === "gemini-4-argon") {
    return NO_ARGON;
  }
  if (params.effort === "low") {
    return NO_LOW;
  }
  return undefined;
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
  ["effort", TO_LOW, NO_LOW, "effort", undefined],
] as const)(
  "a change of %s sent while agy opens is answered with what the agy that opens says to it",
  async (...row) => {
    const [, request, words, field, held] = row;
    const opened = Promise.withResolvers<void>();
    const first = scriptedAgy();
    const second = scriptedAgy({ refuse: refusingArgonAndLow, openHeld: opened.promise });
    const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
    const stdin = createLineStream();
    const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    await loseAgy(harness, first);
    stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect" }));
    await waitUntil(() => second.calls.some((call) => call.method === "reopen"), "the next agy's open");
    stdin.push(controlLine("change-1", request));
    await letSessionRun();
    const isAnsweredBeforeOpen = findControlReply(harness.emitted, "change-1") !== undefined;
    opened.resolve();
    await waitUntil(() => findControlReply(harness.emitted, "change-1") !== undefined, "the change's answer");
    stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
    await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined, "the settings read");
    stdin.end();
    await running;

    expect(isAnsweredBeforeOpen).toBe(false);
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
    const first = scriptedAgy({ refuse: refusingArgonAndLow });
    const second = scriptedAgy({ refuse: refusingArgonAndLow });
    const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
    const stdin = createLineStream();
    const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    if (isStartedForIt) {
      await loseAgy(harness, first);
    }
    stdin.push(controlLine("model-1", TO_ARGON));
    await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the change's answer");
    stdin.end();
    await running;

    expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(NO_ARGON));
  },
);

test("a model or a level agy does not list is refused at once, and the session keeps what it had", async () => {
  const agy = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`, "--effort=high"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push(controlLine("model-1", { subtype: "set_model", model: "claude-antigravity--gem-4-xenon" }));
  const toMax = { subtype: "apply_flag_settings", settings: { effortLevel: "max" } };
  stdin.push(controlLine("effort-1", toMax));
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined, "the settings read");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith("does not offer the model"));
  expect(findControlReply(harness.emitted, "effort-1")).toMatchObject(
    refusedWith("available: low, medium, high"),
  );
  expect(appliedOf(harness.emitted, "settings-1")).toMatchObject({ model: NEON, effort: "high" });
});

test("a model chosen after an initialize whose open failed with an error starts agy for it, and says what agy said", async () => {
  const later = scriptedAgy({ refuse: refusingArgonAndLow });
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
  const failing = scriptedAgy({ refuse: () => STORE_LOCKED, openHeld: opened.promise });
  const third = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, failing, third]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect" }));
  await waitUntil(() => failing.calls.some((call) => call.method === "reopen"), "the next agy's open");
  stdin.push(controlLine("model-1", TO_ARGON));
  await letSessionRun();
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the change's answer");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "reconnect-1")).toMatchObject(refusedWith(STORE_LOCKED));
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  expect(askedOf(third, "model")).toEqual(["gemini-4-argon"]);
});

test("a change whose open throws after adopting agy closes that agy, restores the prior model, and agrees with session state", async () => {
  let isClosed = false;
  const first = scriptedAgy();
  const raw = scriptedAgy();
  const close = (): void => {
    isClosed = true;
    raw.connection.close();
  };
  const second: FakeAgy = { ...raw, connection: { ...raw.connection, close } };
  const third = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const deps = adoptingDeps(startingInTurn(harness, [first, second, third]), { nth: 2 });
  const running = runAcpSession(deps, stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("model-1", TO_ARGON));
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined, "the model failure");
  const wasClosedAtFailure = isClosed;
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined, "the settings read");
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length === 1, "the next turn on a fresh agy");
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
  expect(wasClosedAtFailure).toBe(true);
  expect(findControlReply(harness.emitted, "settings-1")).toMatchObject(refusedWith(ADOPTION_BOOM));
  expect(askedOf(second, "model")).toEqual(["gemini-4-argon"]);
  expect(askedOf(third, "model")).toEqual(["gemini-4-neon"]);
});
