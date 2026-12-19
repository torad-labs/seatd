import { expect, test } from "bun:test";
import { controlLine, findControlReply } from "./_acp-fake.ts";
import {
  commandHook,
  type HooksScene,
  INITIALIZE,
  settingsOf,
  startHooksScene,
  userLine,
} from "./_acp-hooks-scene.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";

/*
 * A `priority: "now"` prompt under UserPromptSubmit: it cancels the running turn only once its hooks let it through,
 * never when they block it, and never when Desktop withdrew it (`cancel_async_message`) while they read it.
 */

const LOGIN_HOOK = "/state/splice-login-hook.sh";
const LOGIN_SETTINGS: JsonRecord = settingsOf([["UserPromptSubmit", [commandHook(LOGIN_HOOK)]]]);
const NOW_PROMPT = "stop and do this";
const CANCEL_SETTLE_MS = 20;

function promptTexts(
  calls: readonly { readonly method: string; readonly params: JsonRecord }[],
): readonly string[] {
  return calls
    .filter((call) => call.method === "session/prompt")
    .map((call) => JSON.stringify(call.params.prompt));
}

/** Each result's message uuid and stop reason, in the order Desktop was told. */
function resultPairsOf(scene: HooksScene): readonly (readonly (string | undefined)[])[] {
  return scene.harness.emitted
    .filter((line) => line.type === "result")
    .map((line) => [stringField(line, "user_message_uuid"), stringField(line, "stop_reason")]);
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

test("Send Now after a held steer and mode interrupts without waiting for the long turn", async () => {
  const turn = Promise.withResolvers<void>();
  const hold = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    canSteer: true,
    answers: {
      [LOGIN_HOOK]: (payload: JsonRecord) => {
        if (payload.prompt === "held") {
          return { until: hold.promise };
        }
        return { stdout: "" };
      },
    },
    prompt: async (index: number) => {
      if (index === 0) {
        await turn.promise;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    },
  });
  try {
    scene.stdin.push(INITIALIZE);
    scene.stdin.push(userLine("long", "long"));
    await waitUntil(() => promptTexts(scene.agy.calls).length === 1);
    scene.stdin.push(userLine("held", "held"));
    await waitUntil(() => scene.runs.some((run) => run.payload.prompt === "held"));
    scene.stdin.push(controlLine("restrict", { subtype: "set_permission_mode", mode: "plan" }));
    scene.stdin.push(userLine("urgent", NOW_PROMPT, { priority: "now" }));
    scene.stdin.push(controlLine("ping", { subtype: "get_binary_version" }));
    await waitUntil(() => findControlReply(scene.harness.emitted, "ping") !== undefined);
    hold.resolve();
    await waitUntil(() => promptTexts(scene.agy.calls).length === 2);
    await waitUntil(() => scene.agy.calls.some((call) => call.method === "session/cancel"));
    expect(findControlReply(scene.harness.emitted, "restrict")).toMatchObject({
      response: { subtype: "success" },
    });
  } finally {
    turn.resolve();
    hold.resolve();
    scene.stdin.end();
    await scene.running;
  }
  expect(promptTexts(scene.agy.calls).at(-1)).toContain(NOW_PROMPT);
});

test("Send Now interrupts only the active turn and preserves unsteerable work before its mode", async () => {
  const turn = Promise.withResolvers<void>();
  const first = Promise.withResolvers<void>();
  const second = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    canSteer: false,
    answers: { [LOGIN_HOOK]: spliceLoginHook },
    prompt: async (index: number) => {
      await [turn, first, second][index]?.promise;
      return { kind: "result", result: { stopReason: "end_turn" } };
    },
  });
  try {
    scene.stdin.push(INITIALIZE);
    scene.stdin.push(userLine("long", "long"));
    await waitUntil(() => promptTexts(scene.agy.calls).length === 1);
    scene.stdin.push(userLine("first", "first waiting"));
    scene.stdin.push(userLine("second", "second waiting"));
    scene.stdin.push(controlLine("plan", { subtype: "set_permission_mode", mode: "plan" }));
    scene.stdin.push(userLine("ordinary", "also waiting"));
    scene.stdin.push(userLine("peer", "peer note", { origin: { kind: "peer" } }));
    scene.stdin.push(userLine("urgent", NOW_PROMPT, { priority: "now" }));
    scene.stdin.push(controlLine("ping", { subtype: "get_binary_version" }));
    await waitUntil(() => findControlReply(scene.harness.emitted, "ping") !== undefined);
    await waitUntil(() => scene.agy.calls.some((call) => call.method === "session/cancel"));
    expect(promptTexts(scene.agy.calls)).toHaveLength(1);
    expect(scene.runs.find((run) => run.payload.prompt === NOW_PROMPT)?.payload.permission_mode).toBe("plan");
    turn.resolve();
    await waitUntil(() => promptTexts(scene.agy.calls).length === 2);
    expect(findControlReply(scene.harness.emitted, "plan")).toBeUndefined();
    first.resolve();
    await waitUntil(() => findControlReply(scene.harness.emitted, "plan") !== undefined);
    expect(scene.agy.calls.filter((call) => call.method === "session/cancel")).toHaveLength(1);
  } finally {
    turn.resolve();
    first.resolve();
    second.resolve();
    scene.stdin.end();
    await scene.running;
  }
  expect(promptTexts(scene.agy.calls)).toEqual([
    expect.stringContaining("long"),
    expect.stringContaining("first waiting"),
    expect.stringContaining("second waiting"),
    expect.stringContaining(NOW_PROMPT),
    expect.stringContaining("also waiting"),
    expect.stringContaining("peer note"),
  ]);
});

test("hooks that allow during a later turn do not interrupt that turn for the mode", async () => {
  const first = Promise.withResolvers<AcpAnswer>();
  const second = Promise.withResolvers<AcpAnswer>();
  const gate = Promise.withResolvers<void>();
  const begun = Promise.withResolvers<void>();
  const scene = startHooksScene({
    settings: LOGIN_SETTINGS,
    canSteer: false,
    answers: {
      [LOGIN_HOOK]: (payload: JsonRecord): { readonly until?: Promise<void> } => {
        if (payload.prompt === NOW_PROMPT) {
          begun.resolve();
          return { until: gate.promise };
        }
        return {};
      },
    },
    prompt: (index: number): Promise<AcpAnswer> => {
      if (index === 0) {
        return first.promise;
      }
      if (index === 1) {
        return second.promise;
      }
      return Promise.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    },
  });
  const cancels = (): number => scene.agy.calls.filter((call) => call.method === "session/cancel").length;
  try {
    scene.stdin.push(INITIALIZE);
    scene.stdin.push(userLine("u-1", "first task"));
    await waitUntil(() => promptTexts(scene.agy.calls).length === 1, "the first prompt given");
    scene.stdin.push(userLine("u-2", "second task"));
    scene.stdin.push(controlLine("rename-1", { subtype: "rename_session", title: "Renamed" }));
    scene.stdin.push(controlLine("plan", { subtype: "set_permission_mode", mode: "plan" }));
    scene.stdin.push(userLine("u-now", NOW_PROMPT, { priority: "now" }));
    await begun.promise;
    scene.stdin.push(controlLine("stop-1", { subtype: "interrupt" }));
    await waitUntil(() => cancels() === 1, "agy told to cancel the first turn");
    first.resolve({ kind: "result", result: { stopReason: "cancelled" } });
    await waitUntil(() => promptTexts(scene.agy.calls).length === 2, "the second prompt given");
    const before = cancels();
    gate.resolve();
    await Bun.sleep(CANCEL_SETTLE_MS);
    expect(cancels()).toBe(before);
    second.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => findControlReply(scene.harness.emitted, "plan") !== undefined, "the mode answered");
  } finally {
    first.resolve({ kind: "result", result: { stopReason: "cancelled" } });
    second.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    gate.resolve();
    scene.stdin.end();
    await scene.running;
  }
  expect(resultPairsOf(scene)).toEqual([
    ["u-1", "cancelled"],
    ["u-2", "end_turn"],
    ["u-now", "end_turn"],
  ]);
});
