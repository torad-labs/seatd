import { expect, test } from "bun:test";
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
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { arrayField, recordField, stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Regression tests for rollback when post-open adoption throws (`acp-session-adopt.service.ts`):
 * - an undelivered resume handoff is preserved across retry, and turns that arrive while adoption fails ride the
 *   retry too, because the delivery cursor (`sessionMap.lastSyncedUuid`) advances only once adoption succeeds;
 * - an MCP registration write error during post-open resync does not poison `mcpRefreshChain` for later opens;
 * - a cleanup error (such as `connection.close()` throwing) does not abort state rollback or hide the original error;
 * - a configuration change arriving while adoption is still pending waits for adoption to settle;
 * - a cleanup in `finally` that throws persistently does not replace the original adoption error.
 */

const NEON = "claude-antigravity--gem-4-neon";
const ARGON = "claude-antigravity--gem-4-argon";
const RESYNC_BOOM = "mode resync transport failed";

function refusedWith(words: string): JsonRecord {
  return { response: { subtype: "error", error: expect.stringContaining(words) } };
}

/** An `agy` that holds its open and throws `RESYNC_BOOM` on `session/set_mode` (`plan`). */
function throwingOnPlanAgy(
  openHeld: Promise<void>,
  options?: { readonly closeError?: Error; readonly resyncHeld?: Promise<void> },
): ReturnType<typeof createFakeAgy> {
  const raw = createFakeAgy(async (method, params): Promise<AcpAnswer> => {
    if (method === "session/new" || method === "session/resume") {
      await openHeld;
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/set_mode" && params.modeId === "plan") {
      await options?.resyncHeld;
      throw new Error(RESYNC_BOOM);
    }
    return { kind: "result", result: {} };
  });
  if (options?.closeError === undefined) {
    return raw;
  }
  const { closeError } = options;
  return {
    ...raw,
    connection: {
      ...raw.connection,
      close: (): void => {
        raw.connection.close();
        throw closeError;
      },
    },
  };
}

/** Ends `agy` and waits until the session tells Desktop it lost the connection. */
async function loseAgy(
  harness: ReturnType<typeof createSessionHarness>,
  agy: { closeIncoming(): void },
): Promise<void> {
  agy.closeIncoming();
  await waitUntil(
    () =>
      harness.emitted.some((line) => stringField(line, "content")?.includes("closed unexpectedly") === true),
    "the session telling Desktop it lost agy",
  );
}

test("a turn that arrives while adoption fails rides the retried open: both the retained and the new delta reach agy", async () => {
  const opened = Promise.withResolvers<void>();
  const first = throwingOnPlanAgy(opened.promise);
  const second = scriptedAgy();
  // The transcript already holds delta A (unsent); turn B is appended after adoption fails, before the retry.
  const existingTranscript = [
    JSON.stringify({ type: "user", uuid: "u-old", message: { role: "user", content: "Old turn" } }),
    JSON.stringify({
      type: "user",
      uuid: "u-missed",
      message: { role: "user", content: "UNSENT_TURN_CONTEXT" },
    }),
    JSON.stringify({
      type: "assistant",
      uuid: "u-behind",
      message: { role: "assistant", content: "A newer turn B" },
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
  // The cursor did not advance: the failed adoption left the map where it was.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).toBe("u-old");
  // B arrives while no agent is adopted: it is kept and starts the retry.
  stdin.push(userLine("u-next"));
  await waitUntil(() => turnResults(harness.emitted).length === 1);
  stdin.end();
  await running;

  expect(findControlReply(harness.emitted, "init-1")).toMatchObject(refusedWith(RESYNC_BOOM));
  // After the successful retry, the map holds the cursor at the end of the transcript (turn B included), proving
  // adoption advanced it once instead of pre-writing it before adoption.
  expect(harness.sessionMappings.get("desk-1")?.lastSyncedUuid).not.toBe("u-old");
  const promptCall = second.calls.find((call) => call.method === "session/prompt");
  const promptText = JSON.stringify(arrayField(promptCall?.params, "prompt"));
  expect(promptText).toContain("UNSENT_TURN_CONTEXT");
  expect(promptText).toContain("A newer turn B");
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
