import { expect, test } from "bun:test";
import { letSessionRun, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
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
import { runAcpSession } from "./acp-session.service.ts";

/*
 * An effort `agy` refused at its open is `agy`'s answer from the moment it gives it, not from the moment the open
 * finishes. Desktop may close the session while the rest of that open is still in flight — its `session/set_mode`, or
 * the writing of the session record — and the change must still be answered with what `agy` said of that level,
 * never with "session closed before agy answered", which would hide an answer the session already has.
 *
 * It is also only that level's answer: a change asking for another level, never sent to `agy`, is not answered with
 * this refusal's words. That last one is a guard rather than a fix of its own: today every step that drops a level
 * records that same level's refusal in the same moment, so no other answer can reach for these words.
 */

const NEON = "claude-antigravity--gem-4-neon";
const REFUSED_CODE = -32_602;
const NO_MAX = 'Thinking level "max" is not offered for model "Gemini 4 Neon"';
const TO_MAX: JsonRecord = { subtype: "apply_flag_settings", settings: { effortLevel: "max" } };
const TO_HIGH: JsonRecord = { subtype: "apply_flag_settings", settings: { effortLevel: "high" } };
const CLOSED = "session closed before agy answered";

/** An `agy` that refuses `max` at open and then holds the step a test names, so a close can land inside the open. */
function holdingAgy(held: Promise<void>, heldMethod: string): ReturnType<typeof createFakeAgy> {
  return createFakeAgy(async (method, params): Promise<AcpAnswer> => {
    if (method === "session/set_config_option" && params.configId === "thought_level") {
      return { kind: "refused", code: REFUSED_CODE, message: NO_MAX };
    }
    if (method === heldMethod) {
      await held;
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    return { kind: "result", result: {} };
  });
}

test("an effort agy refused at open is answered in agy's words when the close lands inside that open", async () => {
  const heldMethod = "session/set_mode";
  {
    const held = Promise.withResolvers<void>();
    const first = scriptedAgy();
    // The running `agy` ends under the change, so the change itself starts the next one and waits for its open.
    first.endAt("session/set_config_option");
    const second = holdingAgy(held.promise, heldMethod);
    const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
    const stdin = createLineStream();
    const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

    stdin.push(controlLine("init-1", { subtype: "initialize" }));
    await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
    stdin.push(controlLine("effort-1", TO_MAX));
    await waitUntil(
      () => second.calls.some((call) => call.method === "session/set_config_option"),
      "the agy started for the change was asked for the effort",
    );
    await waitUntil(
      () => second.calls.some((call) => call.method === heldMethod),
      "the open reached the step the test holds",
    );
    // Desktop goes away while the rest of that open is still waiting on that step.
    stdin.end();
    await letSessionRun();
    held.resolve();
    await running;

    const answer = findControlReply(harness.emitted, "effort-1");
    expect(answer).toBeDefined();
    expect(answer).toMatchObject({ response: { subtype: "error", error: expect.stringContaining(NO_MAX) } });
    expect(JSON.stringify(answer)).not.toContain(CLOSED);
  }
});

test("an open that refuses effort then fails on mode leaves the requested effort for the retry", async () => {
  const first = scriptedAgy({
    refuse(method: string, params: JsonRecord): string | undefined {
      if (params.configId === "thought_level") {
        return NO_MAX;
      }
      if (method === "session/set_mode") {
        return "mode refused";
      }
    },
  });
  const harness = createSessionHarness({ argv: [`--model=${NEON}`, "--effort=max"], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, scriptedAgy()]), stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  stdin.push(controlLine("failed", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "failed") !== undefined);
  stdin.push(controlLine("retry", { subtype: "set_model", model: NEON }));
  await waitUntil(() => findControlReply(harness.emitted, "retry") !== undefined);
  stdin.push(controlLine("read", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "read") !== undefined);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "failed")).toMatchObject({
    response: { subtype: "error", error: expect.stringContaining("mode refused") },
  });
  expect(findControlReply(harness.emitted, "retry")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "read")).toMatchObject({
    response: { response: { effective: { effortLevel: "max" } } },
  });
});

/** The guard on the level: the words of a refusal are only ever given to a change that asked for that same level. */
test("a level never sent to agy is not answered with another level's refusal", async () => {
  const held = Promise.withResolvers<void>();
  const first = scriptedAgy();
  first.endAt("session/set_config_option");
  const second = holdingAgy(held.promise, "session/set_mode");
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("effort-1", TO_MAX));
  await waitUntil(
    () => second.calls.some((call) => call.method === "session/set_config_option"),
    "the agy started for the change was asked for max",
  );
  stdin.push(controlLine("effort-2", TO_HIGH));
  await letSessionRun();
  stdin.end();
  await letSessionRun();
  held.resolve();
  await running;

  const second2 = findControlReply(harness.emitted, "effort-2");
  expect(second2).toBeDefined();
  expect(JSON.stringify(second2)).not.toContain(NO_MAX);
});
