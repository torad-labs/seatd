import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import { commandHook, INITIALIZE, settingsOf, startHooksScene, userLine } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * A `priority: "now"` prompt under UserPromptSubmit: it cancels the running turn only once its hooks let it through,
 * never when they block it, and never when Desktop withdrew it (`cancel_async_message`) while they read it.
 */

const LOGIN_HOOK = "/state/splice-login-hook.sh";
const LOGIN_SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(LOGIN_HOOK)]]]);
const NOW_PROMPT = "stop and do this";

function promptTexts(
  calls: readonly { readonly method: string; readonly params: JsonRecord }[],
): readonly string[] {
  return calls
    .filter((call) => call.method === "session/prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

/** Splice's login hook: it blocks `/login` and lets every other prompt through. */
function spliceLoginHook(payload: JsonRecord): { readonly stdout: string } {
  if (stringField(payload, "prompt")?.startsWith("/login") !== true) {
    return { stdout: "" };
  }
  return { stdout: JSON.stringify({ decision: "block", reason: "Opened splice's accounts page." }) };
}

test("a priority now prompt cancels the running turn only once its hook allows it, never when it blocks", async () => {
  const turn = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    answers: {
      [LOGIN_HOOK]: (payload: JsonRecord) => {
        if (payload.prompt === NOW_PROMPT) {
          return { until: gate.promise };
        }
        return spliceLoginHook(payload);
      },
    },
    turnUpdates: [[{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } }]],
    prompt: async (index: number) => {
      if (index === 0) {
        await turn.promise;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    },
  });
  const cancels = (): number => scene.agy.calls.filter((call) => call.method === "session/cancel").length;
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "stream_event"));
  scene.stdin.push(userLine("u-login", "/login", { priority: "now" }));
  await waitUntil(() => scene.runs.length === 2);
  scene.stdin.push(userLine("u-now", NOW_PROMPT, { priority: "now" }));
  await waitUntil(() => scene.runs.some((run) => run.payload.prompt === NOW_PROMPT));
  await Bun.sleep(1);
  expect(cancels()).toBe(0);
  gate.resolve();
  await waitUntil(() => cancels() === 1);
  turn.resolve();
  // The turn that was running, the blocked /login answered on its own, and the prompt that interrupted.
  const turnsDrawn = 3;
  await waitUntil(() => scene.harness.emitted.filter((line) => line.type === "result").length === turnsDrawn);
  scene.stdin.end();
  await scene.running;

  expect(promptTexts(scene.agy.calls).at(-1)).toContain(NOW_PROMPT);
});

test("a priority now prompt Desktop withdraws while its hook reads it never cancels the running turn", async () => {
  const turn = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    answers: {
      [LOGIN_HOOK]: (payload: JsonRecord) => {
        if (payload.prompt === NOW_PROMPT) {
          return { until: gate.promise };
        }
        return { stdout: "" };
      },
    },
    turnUpdates: [[{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } }]],
    prompt: async (index: number) => {
      if (index === 0) {
        await turn.promise;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "stream_event"));
  scene.stdin.push(userLine("u-now", NOW_PROMPT, { priority: "now" }));
  await waitUntil(() => scene.runs.some((run) => run.payload.prompt === NOW_PROMPT));
  const withdraw = wireObject([
    ["subtype", "cancel_async_message"],
    ["message_uuid", "u-now"],
  ]);
  scene.stdin.push(controlLine("cancel-1", withdraw));
  await waitUntil(() => findControlReply(scene.harness.emitted, "cancel-1") !== undefined);
  gate.resolve();
  await Bun.sleep(1);
  turn.resolve();
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  scene.stdin.end();
  await scene.running;

  const reply = recordField(findControlReply(scene.harness.emitted, "cancel-1"), "response");
  expect(recordField(reply, "response")?.cancelled).toBe(true);
  expect(scene.agy.calls.filter((call) => call.method === "session/cancel")).toEqual([]);
  expect(promptTexts(scene.agy.calls).join()).not.toContain(NOW_PROMPT);
});
