import { expect, test } from "bun:test";
import { ARGON, loseAgy, NEON, RESYNC_BOOM, refusedWith, throwingOnPlanAgy } from "./_acp-adopt-helpers.ts";
import { letSessionRun, scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  findControlReply,
  ROSTER_RESULT,
  ROSTER_SESSION_ID,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression tests for rollback when post-open adoption throws (`acp-session-adopt.service.ts`):
 * - an undelivered resume handoff is preserved across retry, and turns that arrive while adoption fails ride the
 *   retry too, because the delivery cursor (`sessionMap.lastSyncedUuid`) advances only once adoption succeeds;
 * - an MCP registration write error during post-open resync does not poison `mcpRefreshChain` for later opens;
 * - a cleanup error (such as `connection.close()` throwing) does not abort state rollback or hide the original error;
 * - a configuration change arriving while adoption is still pending waits for adoption to settle.
 */

/** Seeds a session whose transcript holds delta A only, with turn B appended later by the test. */
function seedFailedAdoptionRetry(first: ReturnType<typeof throwingOnPlanAgy>): {
  transcriptRef: { current: string };
  turnB: string;
  harness: ReturnType<typeof createSessionHarness>;
} {
  // The transcript starts with delta A only; turn B is appended after the failed adoption, before the retry's open.
  const transcriptRef = {
    current: [
      JSON.stringify({ type: "user", uuid: "u-old", message: { role: "user", content: "Old turn" } }),
      JSON.stringify({
        type: "user",
        uuid: "u-missed",
        message: { role: "user", content: "UNSENT_TURN_CONTEXT" },
      }),
    ].join("\n"),
  };
  const turnB = JSON.stringify({
    type: "user",
    uuid: "u-behind",
    message: { role: "user", content: "A newer turn B" },
  });
  const initialMappings = new Map([["desk-1", { agySessionId: ROSTER_SESSION_ID, lastSyncedUuid: "u-old" }]]);
  const harness = createSessionHarness({
    argv: [`--model=${NEON}`, "--resume=desk-1"],
    agy: first,
    existingTranscriptRef: transcriptRef,
    initialMappings,
  });
  return { transcriptRef, turnB, harness };
}

test("a turn appended during the failed adoption rides the retry: A and B reach agy exactly once, in order", async () => {
  const opened = Promise.withResolvers<void>();
  const first = throwingOnPlanAgy(opened.promise);
  const second = scriptedAgy();
  const { transcriptRef, turnB, harness } = seedFailedAdoptionRetry(first);
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => first.calls.some((call) => call.method === "session/resume"), "first resume");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined);
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  // The cursor did not advance: the failed adoption left the map where it was, and wrote nothing.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-old");
  expect(harness.sessionMapWrites).toEqual([]);
  // A's delivery did not happen: append turn B to the transcript, then send a message, which opens the retry.
  transcriptRef.current = [transcriptRef.current, turnB].join("\n");
  stdin.push(userLine("u-next"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(RESYNC_BOOM));
  const promptCall = second.calls.find((call) => call.method === "session/prompt");
  const promptText = JSON.stringify(arrayField(promptCall?.params, "prompt"));
  const aIndex = promptText.indexOf("UNSENT_TURN_CONTEXT");
  const bIndex = promptText.indexOf("A newer turn B");
  expect(aIndex).toBeGreaterThanOrEqual(0);
  expect(bIndex).toBeGreaterThanOrEqual(0);
  expect(aIndex).toBeLessThan(bIndex);
  expect(promptText.indexOf("UNSENT_TURN_CONTEXT", aIndex + 1)).toBe(-1);
  expect(promptText.indexOf("A newer turn B", bIndex + 1)).toBe(-1);
  // The retry published the transcript-end cursor at adoption; the turn's own writes advanced it afterwards.
  const adoptionWrites = harness.sessionMapWrites.filter(
    (write) => write.mapping.lastSyncedUuid === "u-behind",
  );
  expect(adoptionWrites).toHaveLength(1);
  expect(harness.sessionMapWrites.at(-1)?.mapping.lastSyncedUuid).not.toBe("u-behind");
});

test("an undelivered resume handoff survives a failed adoption and reaches the retried agy", async () => {
  const opened = Promise.withResolvers<void>();
  const first = throwingOnPlanAgy(opened.promise);
  const second = scriptedAgy();
  const existingTranscript = [
    JSON.stringify({ type: "user", uuid: "u-old", message: { role: "user", content: "Old turn" } }),
    JSON.stringify({
      type: "user",
      uuid: "u-missed",
      message: { role: "user", content: "UNSENT_TURN_CONTEXT" },
    }),
  ].join("\n");
  const initialMappings = new Map([["desk-1", { agySessionId: ROSTER_SESSION_ID, lastSyncedUuid: "u-old" }]]);
  const harness = createSessionHarness({
    argv: [`--model=${NEON}`, "--resume=desk-1"],
    agy: first,
    existingTranscript,
    initialMappings,
  });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => first.calls.some((call) => call.method === "session/resume"), "first resume");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined);
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(userLine("u-next"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(RESYNC_BOOM));
  const promptCall = second.calls.find((call) => call.method === "session/prompt");
  const promptText = JSON.stringify(arrayField(promptCall?.params, "prompt"));
  expect(promptText).toContain("UNSENT_TURN_CONTEXT");
});

test("an MCP resync failure during post-open adoption does not poison subsequent opens", async () => {
  const opened = Promise.withResolvers<void>();
  const first = scriptedAgy();
  let resumes = 0;
  const second = createFakeAgy(async (method): Promise<AcpAnswer> => {
    if (method === "session/resume") {
      resumes += 1;
      if (resumes === 1) {
        await opened.promise;
        return { kind: "result", result: ROSTER_RESULT };
      }
      throw new Error("mcp resync failed");
    }
    return { kind: "result", result: {} };
  });
  const third = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second, third]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  first.endAt("session/resume");
  stdin.push(controlLine("reconnect-1", { subtype: "mcp_reconnect" }));
  await waitUntil(() => second.calls.some((call) => call.method === "session/resume"), "second open");
  stdin.push(controlLine("mcp-1", { subtype: "mcp_set_servers", sdkMcpServers: ["alpha"] }));
  await letSessionRun();
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "reconnect-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "reconnect-1")).toMatchObject(refusedWith("mcp resync failed"));
  expect(turnResults(harness.emitted).map((line) => stringField(line, "subtype"))).toEqual(["success"]);
});

test("a cleanup error during rollback still clears live state, restores the model, and preserves the original error", async () => {
  const opened = Promise.withResolvers<void>();
  const first = scriptedAgy();
  const second = throwingOnPlanAgy(opened.promise, { closeError: new Error("close exploded") });
  const third = scriptedAgy();
  const harness = createSessionHarness({ argv: [`--model=${NEON}`], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second, third]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  await loseAgy(harness, first);
  stdin.push(controlLine("model-1", { subtype: "set_model", model: ARGON }));
  await waitUntil(() => second.calls.some((call) => call.method === "session/resume"), "second open");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined);
  opened.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined);
  stdin.push(userLine("u-1"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "model-1")).toMatchObject(refusedWith(RESYNC_BOOM));
  expect(findControlReply(harness.emitted, "settings-1")).toMatchObject(refusedWith(RESYNC_BOOM));
  expect(
    third.calls
      .filter((call) => call.method === "session/set_config_option" && call.params.configId === "model")
      .map((call) => call.params.value),
  ).toEqual(["gemini-4-neon"]);
});

test("a model change sent while adoption resync is pending waits for adoption to settle and is not undone by rollback", async () => {
  const openHeld = Promise.withResolvers<void>();
  const resyncHeld = Promise.withResolvers<void>();
  const first = throwingOnPlanAgy(openHeld.promise, { resyncHeld: resyncHeld.promise });
  const second = scriptedAgy();
  const harness = createSessionHarness({ argv: [], agy: first });
  const stdin = createLineStream();
  const running = runAcpSession(startingInTurn(harness, [first, second]), stdin.iterable);

  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => first.calls.some((call) => call.method === "session/new"), "first open");
  stdin.push(controlLine("mode-1", { subtype: "set_permission_mode", mode: "plan" }));
  await waitUntil(() => findControlReply(harness.emitted, "mode-1") !== undefined);
  openHeld.resolve();
  await waitUntil(
    () => first.calls.some((call) => call.method === "session/set_mode" && call.params.modeId === "plan"),
    "pending mode resync",
  );
  stdin.push(controlLine("model-1", { subtype: "set_model", model: NEON }));
  await letSessionRun();
  const repliedBeforeResyncSettled = findControlReply(harness.emitted, "model-1") !== undefined;
  resyncHeld.resolve();
  await waitUntil(() => findControlReply(harness.emitted, "model-1") !== undefined);
  stdin.push(controlLine("settings-1", { subtype: "get_settings" }));
  await waitUntil(() => findControlReply(harness.emitted, "settings-1") !== undefined);
  stdin.end();
  await running;

  expect(repliedBeforeResyncSettled).toBe(false);
  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(RESYNC_BOOM));
  expect(findControlReply(harness.emitted, "model-1")).toMatchObject({ response: { subtype: "success" } });
  const applied = recordField(
    recordField(recordField(findControlReply(harness.emitted, "settings-1"), "response"), "response"),
    "applied",
  );
  expect(stringField(applied, "model")).toBe(NEON);
  expect(
    second.calls
      .filter((call) => call.method === "session/set_config_option" && call.params.configId === "model")
      .map((call) => call.params.value),
  ).toEqual(["gemini-4-neon"]);
});
