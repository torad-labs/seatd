import { expect, test } from "bun:test";
import { commandHook, INITIALIZE, settingsOf, startHooksScene, userLine } from "./_acp-hooks-scene.ts";
import { LOGIN_HOOK, LOGIN_SETTINGS, OPENED, promptTexts, spliceLoginHook } from "./_acp-login-hook-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import {
  arrayField,
  isJsonRecord,
  parseJsonRecordLine,
  recordField,
  stringField,
  wireObject,
} from "./acp-json.policy.ts";

/*
 * UserPromptSubmit on an `agy` session: Splice's `/login`
 * hook (laid in `<state>/desktop-hooks.json`) answers `/login` with its block reason and the prompt never reaches
 * `agy`; a `/login` sent while a turn runs never mixes into that turn's answer; a hook's added context goes to `agy`
 * beside the prompt, never as the person's words; prompts reach `agy` in the order Desktop sent them; a peer message
 * never runs the hook.
 */

function assistantTexts(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .filter((line) => line.type === "assistant")
    .flatMap((line) => arrayField(recordField(line, "message"), "content"))
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "");
}

/** What `agy` was told beside each prompt, which the person did not say. */
function contextTexts(
  calls: readonly { readonly method: string; readonly params: JsonRecord }[],
): readonly string[] {
  return calls
    .filter((call) => call.method === "prompt")
    .map((call) => arrayField(call.params, "context").join("\n"));
}

test("the login hook intercepts local requests before and during a peer /login, never mixing the replies", async () => {
  const turn = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    answers: { [LOGIN_HOOK]: spliceLoginHook },
    turnUpdates: [[{ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Working" } }]],
    prompt: async (index: number) => {
      if (index === 0) {
        await turn.promise;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-login", "/login", { priority: "next" }));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  expect(promptTexts(scene.agy.calls)).toEqual([]);
  expect(assistantTexts(scene.harness.emitted)).toEqual([OPENED]);
  expect(scene.harness.emitted.find((line) => line.type === "result")?.is_error).toBe(false);
  expect(scene.harness.emitted.some((line) => line.type === "user" && line.uuid === "u-login")).toBe(true);

  const origin = wireObject([
    ["kind", "peer"],
    ["msg_id", "m-1"],
  ]);
  scene.stdin.push(userLine("u-peer", "/login", { origin }));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "stream_event"));
  expect(scene.runs.map((run) => [stringField(run.payload, "hook_event_name"), run.payload.prompt])).toEqual([
    ["UserPromptSubmit", "/login"],
  ]);
  scene.stdin.push(userLine("u-login-mid", "/login", { priority: "next" }));
  await waitUntil(() => scene.runs.filter((run) => run.payload.prompt === "/login").length === 2);
  turn.resolve();
  const results = 3;
  await waitUntil(() => scene.harness.emitted.filter((line) => line.type === "result").length === results);
  scene.stdin.end();
  await scene.running;

  const prompts = promptTexts(scene.agy.calls);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain("/login");
  expect(assistantTexts(scene.harness.emitted)).toEqual([OPENED, "Working", OPENED]);
});

test("a slow prompt hook keeps context with its prompt in submission order, dropping a denied prompt", async () => {
  const slow = Promise.withResolvers<void>();
  const context = {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "splice login: done" },
  };
  const scene = startHooksScene({
    settings: settingsOf([["UserPromptSubmit", [commandHook("gate")]]]),
    answers: {
      gate: (payload: JsonRecord) => {
        if (payload.prompt === "first") {
          return { until: slow.promise, stdout: JSON.stringify(context) };
        }
        if (payload.prompt === "sk-ant-123") {
          return { exitCode: 2, stderr: "Prompts with keys are not sent." };
        }
        return { stdout: "" };
      },
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "first"));
  scene.stdin.push(userLine("u-2", "second", { priority: "later" }));
  scene.stdin.push(userLine("u-k", "sk-ant-123", { priority: "later" }));
  await waitUntil(() => scene.runs.length > 0);
  expect(promptTexts(scene.agy.calls)).toEqual([]);
  slow.resolve();
  const submitted = 3;
  await waitUntil(() => scene.harness.emitted.filter((line) => line.type === "result").length === submitted);
  scene.stdin.end();
  await scene.running;

  const prompts = promptTexts(scene.agy.calls);
  expect(prompts).toHaveLength(2);
  expect(prompts[0]).toContain("first");
  expect(prompts.join()).not.toContain("splice login: done");
  expect(prompts[1]).toContain("second");
  expect(prompts.join()).not.toContain("sk-ant-123");
  const contexts = contextTexts(scene.agy.calls);
  expect(contexts[0]).toContain("splice login: done");
  expect(contexts[1]).not.toContain("splice login: done");
  expect(scene.runs.map((run) => run.payload.prompt)).toEqual(["first", "second", "sk-ant-123"]);
  expect(assistantTexts(scene.harness.emitted)).toContain("Prompts with keys are not sent.");
});

test("a prompt typed into a running turn stays queued until the turn ends and its hook allows it, and never runs when blocked", async () => {
  const turn = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    answers: {
      [LOGIN_HOOK]: (payload: JsonRecord) => {
        if (payload.prompt === "also check the tests") {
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
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "stream_event"));
  scene.stdin.push(userLine("u-2", "also check the tests"));
  scene.stdin.push(userLine("u-login", "/login"));
  await waitUntil(() => scene.runs.length === 2);
  turn.resolve();
  await waitUntil(() => scene.harness.emitted.filter((line) => line.type === "result").length === 1);
  await Bun.sleep(1);
  expect(promptTexts(scene.agy.calls)).toHaveLength(1);
  gate.resolve();
  const turnsDrawn = 3;
  await waitUntil(() => scene.harness.emitted.filter((line) => line.type === "result").length === turnsDrawn);
  scene.stdin.end();
  await scene.running;

  const prompts = promptTexts(scene.agy.calls);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("also check the tests");
  expect(assistantTexts(scene.harness.emitted).at(-1)).toBe(OPENED);
});

test("an async UserPromptSubmit hook neither holds the prompt nor blocks it, and nothing it says reaches agy", async () => {
  const held = Promise.withResolvers<void>();
  const settings = parseJsonRecordLine(`{"hooks": {"UserPromptSubmit": [{"hooks": [
    {"type": "command", "command": "log-prompt", "async": true}
  ]}]}}`);
  const scene = startHooksScene({
    settings: settings ?? {},
    answers: {
      "log-prompt": {
        exitCode: 2,
        stderr: "an async hook cannot block",
        stdout: JSON.stringify({
          hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "LOGGED" },
        }),
        until: held.promise,
      },
    },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "hi"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  expect(scene.runs.map((run) => run.command)).toEqual(["log-prompt"]);
  held.resolve();
  scene.stdin.end();
  await scene.running;

  const prompts = promptTexts(scene.agy.calls);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).not.toContain("LOGGED");
  expect(contextTexts(scene.agy.calls).join()).not.toContain("LOGGED");
  expect(assistantTexts(scene.harness.emitted)).not.toContain("an async hook cannot block");
});
