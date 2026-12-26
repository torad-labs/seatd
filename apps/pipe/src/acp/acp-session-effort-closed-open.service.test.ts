import { expect, test } from "bun:test";
import { loseAgy, NEON, refusedWith, settingsSaying } from "./_acp-adopt-helpers.ts";
import { askedOf, letSessionRun, scriptedAgy, startingInTurn } from "./_acp-config-scene.ts";
import { controlLine, createLineStream, createSessionHarness, findControlReply } from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer, JsonRecord } from "./acp.types.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * An effort `agy` refused at its open is `agy`'s answer from the moment it gives it, not from the moment the open
 * finishes: `agy` starts again without the level, and may yet be starting, or fail. Desktop may close the session
 * while the rest of that open is still in flight, and the change must still be answered with what `agy` said of that
 * level, never with "session closed before agy answered", which would hide an answer the session already has.
 *
 * It is also only that level's answer: a change asking for another level, never sent to `agy`, is not answered with
 * this refusal's words. That last one is a guard rather than a fix of its own: today every step that drops a level
 * records that same level's refusal in the same moment, so no other answer can reach for these words.
 */

const NO_MAX = 'Thinking level "max" is not offered for model "Gemini 4 Neon"';
const TO_MAX: JsonRecord = { subtype: "apply_flag_settings", settings: { effortLevel: "max" } };
const TO_HIGH: JsonRecord = { subtype: "apply_flag_settings", settings: { effortLevel: "high" } };
const CLOSED = "session closed before agy answered";

/** An `agy` that refuses `max` and then, as it starts again without it, ends its open as `rest` does. */
function refusingMaxAgy(rest: Promise<AgentAnswer>): FakeAgy {
  return createFakeAgy((method, params, self): AgentAnswer | Promise<AgentAnswer> => {
    if (method === "open" || method === "reopen") {
      if (params.effort === "max") {
        self.emit({ kind: "effort_refused", effort: "max", message: NO_MAX });
      }
      return rest;
    }
    return { kind: "result", result: {} };
  });
}

const OPENED: AgentAnswer = { kind: "result", result: ROSTER_RESULT };

test("an effort agy refused at open is answered in agy's words when the close lands inside that open", async () => {
  const held = Promise.withResolvers<AgentAnswer>();
  const first = scriptedAgy();
  const second = refusingMaxAgy(held.promise);
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("effort-1", TO_MAX));
  await waitUntil(
    () => askedOf(second, "effort").includes("max"),
    "the agy started for the change was asked for the effort",
  );
  // Desktop goes away while `agy` is still starting again without the level.
  stdin.end();
  await letSessionRun();
  held.resolve(OPENED);
  await running;

  const answer = findControlReply(harness.emitted, "effort-1");
  expect(answer).toMatchObject(refusedWith(NO_MAX));
  expect(JSON.stringify(answer)).not.toContain(CLOSED);
});

test("an open that refuses effort and then fails leaves the requested effort for the retry", async () => {
  const failed: AgentAnswer = { kind: "refused", message: "the session store is locked" };
  const first = refusingMaxAgy(Promise.resolve(failed));
  const retried = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`, "--effort=max"], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, retried]), stdin.iterable);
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

  expect(findControlReply(harness.emitted, "failed")).toMatchObject(
    settingsSaying(NEON, "the session store is locked"),
  );
  expect(findControlReply(harness.emitted, "retry")).toMatchObject({ response: { subtype: "success" } });
  expect(findControlReply(harness.emitted, "read")).toMatchObject({
    response: { response: { effective: { effortLevel: "max" } } },
  });
  expect(askedOf(retried, "effort")).toEqual(["max"]);
});

/** The guard on the level: the words of a refusal are only ever given to a change that asked for that same level. */
test("a level never sent to agy is not answered with another level's refusal", async () => {
  const held = Promise.withResolvers<AgentAnswer>();
  const first = scriptedAgy();
  const second = refusingMaxAgy(held.promise);
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("effort-1", TO_MAX));
  await waitUntil(
    () => askedOf(second, "effort").includes("max"),
    "the agy started for the change was asked for max",
  );
  stdin.push(controlLine("effort-2", TO_HIGH));
  await letSessionRun();
  stdin.end();
  await letSessionRun();
  held.resolve(OPENED);
  await running;

  const highAnswer = findControlReply(harness.emitted, "effort-2");
  expect(highAnswer).toBeDefined();
  expect(JSON.stringify(highAnswer)).not.toContain(NO_MAX);
});
