import { expect, test } from "bun:test";

import { commandHook, INITIALIZE, settingsOf, startHooksScene, userLine } from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord } from "./acp.types.ts";
import { jsonObjectOf } from "./acp-hook-settings.policy.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * UserPromptSubmit on an `agy` session, ported from Splice's DesktopAcpHooksTest and DoorLogin: Splice's `/login`
 * hook (laid in `<state>/desktop-hooks.json`) answers `/login` with its block reason and the prompt never reaches
 * `agy`; a `/login` sent while a turn runs never mixes into that turn's answer; a hook's added context goes to `agy`
 * with the prompt; prompts reach `agy` in the order Desktop sent them; a peer message never runs the hook.
 */

const LOGIN_HOOK = "/state/splice-login-hook.sh";
const OPENED = "Opened splice's accounts page in your browser, signed in. Nothing was sent to the model.";
const LOGIN_SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(LOGIN_HOOK)]]]);

function assistantTexts(emitted: readonly JsonRecord[]): readonly string[] {
  return emitted
    .filter((line) => line.type === "assistant")
    .flatMap((line) => arrayField(recordField(line, "message"), "content"))
    .filter(isJsonRecord)
    .map((block) => stringField(block, "text") ?? "");
}

function promptTexts(
  calls: readonly { readonly method: string; readonly params: JsonRecord }[],
): readonly string[] {
  return calls
    .filter((call) => call.method === "session/prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

/** Splice's login hook: it blocks `/login` with its answer and lets every other prompt through. */
function spliceLoginHook(payload: JsonRecord): { readonly stdout: string } {
  if (stringField(payload, "prompt")?.startsWith("/login") !== true) {
    return { stdout: "" };
  }
  return { stdout: JSON.stringify({ decision: "block", reason: OPENED }) };
}

const BLOCK_LOGIN: typeof spliceLoginHook = spliceLoginHook;

test("slash login in an ACP session is answered by the login hook and never reaches agy", async () => {
  const scene = startHooksScene({ settings: LOGIN_SETTINGS, answers: { [LOGIN_HOOK]: BLOCK_LOGIN } });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-login", "/login", { priority: "next" }));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  scene.stdin.end();
  await scene.running;

  expect(scene.runs.map((run) => [stringField(run.payload, "hook_event_name"), run.payload.prompt])).toEqual([
    ["UserPromptSubmit", "/login"],
  ]);
  expect(promptTexts(scene.agy.calls)).toEqual([]);
  expect(assistantTexts(scene.harness.emitted)).toEqual([OPENED]);
  expect(scene.harness.emitted.find((line) => line.type === "result")?.is_error).toBe(false);
  expect(scene.harness.emitted.some((line) => line.type === "user" && line.uuid === "u-login")).toBe(true);
});

test("slash login sent during an active ACP turn does not mix into the live answer", async () => {
  const turn = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    answers: { [LOGIN_HOOK]: BLOCK_LOGIN },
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
  scene.stdin.push(userLine("u-login-mid", "/login", { priority: "next" }));
  await waitUntil(() => scene.runs.some((run) => run.payload.prompt === "/login"));
  turn.resolve();
  await waitUntil(() => scene.harness.emitted.filter((line) => line.type === "result").length === 2);
  scene.stdin.end();
  await scene.running;

  expect(promptTexts(scene.agy.calls)).toHaveLength(1);
  expect(assistantTexts(scene.harness.emitted)).toEqual(["Working", OPENED]);
});

test("a hook's added context reaches agy with the prompt it was given for", async () => {
  const context = {
    hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "splice login: done" },
  };
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    answers: { [LOGIN_HOOK]: { stdout: JSON.stringify(context) } },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "what changed?"));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  scene.stdin.end();
  await scene.running;

  const [prompt] = promptTexts(scene.agy.calls);
  expect(prompt).toContain("splice login: done");
  expect(prompt).toContain("what changed?");
});

test("prompts reach agy in the order sent though an earlier one's hook is slower, and exit 2 blocks one", async () => {
  const slow = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: settingsOf([["UserPromptSubmit", [commandHook("gate")]]]),
    answers: { gate: { until: slow.promise } },
  });
  scene.stdin.push(INITIALIZE);
  scene.stdin.push(userLine("u-1", "first"));
  scene.stdin.push(userLine("u-2", "second"));
  await waitUntil(() => scene.runs.length > 0);
  slow.resolve();
  await waitUntil(() => scene.harness.emitted.filter((line) => line.type === "result").length === 2);
  scene.stdin.end();
  await scene.running;

  const prompts = promptTexts(scene.agy.calls);
  expect(prompts[0]).toContain("first");
  expect(prompts[1]).toContain("second");
  expect(scene.runs.map((run) => run.payload.prompt)).toEqual(["first", "second"]);

  const blocked = startHooksScene({
    settings: settingsOf([["UserPromptSubmit", [commandHook("deny")]]]),
    answers: { deny: { exitCode: 2, stderr: "Prompts with keys are not sent." } },
  });
  blocked.stdin.push(INITIALIZE);
  blocked.stdin.push(userLine("u-k", "sk-ant-123"));
  await waitUntil(() => blocked.harness.emitted.some((line) => line.type === "result"));
  blocked.stdin.end();
  await blocked.running;
  expect(promptTexts(blocked.agy.calls)).toEqual([]);
  expect(assistantTexts(blocked.harness.emitted)).toEqual(["Prompts with keys are not sent."]);
});

test("a peer message never runs UserPromptSubmit, so the login hook cannot take one", async () => {
  const scene = startHooksScene({ settings: LOGIN_SETTINGS, answers: { [LOGIN_HOOK]: BLOCK_LOGIN } });
  scene.stdin.push(INITIALIZE);
  const origin = wireObject([
    ["kind", "peer"],
    ["msg_id", "m-1"],
  ]);
  scene.stdin.push(userLine("u-peer", "/login", { origin }));
  await waitUntil(() => scene.harness.emitted.some((line) => line.type === "result"));
  scene.stdin.end();
  await scene.running;

  expect(scene.runs).toEqual([]);
  expect(promptTexts(scene.agy.calls)).toHaveLength(1);
});

test("a prompt typed into a running turn stays queued until the turn ends and its hook allows it, and never runs when blocked", async () => {
  const turn = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    canSteer: true,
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
  const settings = jsonObjectOf(`{"hooks": {"UserPromptSubmit": [{"hooks": [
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
  expect(assistantTexts(scene.harness.emitted)).not.toContain("an async hook cannot block");
});
