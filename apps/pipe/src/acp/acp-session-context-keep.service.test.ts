import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  ROSTER_RESULT,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { WakeupTranscriptStep, WakeupWatchPort } from "./acp.types.ts";
import { recordField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * What `get_context_usage` keeps of a conversation across its life on `seatd-pipe --acp`: the baseline of a
 * conversation the bridge opened is kept when its first turn ends, whether or not Desktop asked; and a size `agy`
 * reported belongs to its conversation, so one that died never answers for the conversation that replaced it; and
 * what `agy` has written of its transcript is read before the size is answered.
 */

const WINDOW = 1_048_576;
const FIRST_CALL_TOKENS = 18_640;
const PROMPT = "Reply with exactly: OK";
const PROMPT_TOKENS = 5;
const DEAD_CONVERSATION_SIZE = 400_000;
const REPLACEMENT_SIZE = 18_000;
const SPENT = 21_662;
const SESSION_NOT_FOUND = -32_002;
const STEP_SIZE = 52_000;
const USAGE_TOKENS = 420;
const USAGE_OUTPUT_TOKENS = 10;
/** How long the transcript read takes to find the step, longer than the answer takes without waiting for it. */
const READ_MS = 30;

/** One `agy` process: `session/new` opens `agySessionId`; each prompt reports `contextUsed` when it is given. */
function conversationAgy(options: { readonly agySessionId: string; readonly contextUsed?: number }): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "session/resume") {
      return { kind: "refused", code: SESSION_NOT_FOUND, message: "session not found" };
    }
    if (method === "session/new") {
      return { kind: "result", result: { ...ROSTER_RESULT, sessionId: options.agySessionId } };
    }
    if (method === "session/prompt") {
      if (options.contextUsed !== undefined) {
        self.emit(updateEnvelope({ sessionUpdate: "usage_update", used: options.contextUsed, size: WINDOW }));
      }
      const usage = { inputTokens: SPENT, outputTokens: 1, cachedReadTokens: 0, cachedWriteTokens: 0 };
      return { kind: "result", result: { stopReason: "end_turn", usage } };
    }
    return { kind: "result", result: {} };
  });
}

test("the first turn of a conversation the bridge opened keeps its baseline, though Desktop never asked", async () => {
  const baselines = new Map<string, number>();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: conversationAgy({ agySessionId: "agy-sess-1" }),
    agyTranscriptHead: { firstCallTokens: FIRST_CALL_TOKENS, firstInputChars: 0 },
    contextBaselines: baselines,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: PROMPT } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.end();
  await running;
  expect(baselines.get("agy-sess-1")).toBe(FIRST_CALL_TOKENS - PROMPT_TOKENS);
});

test("a replacement gets the whole brief again but never reports the dead session's usage", async () => {
  const first = conversationAgy({ agySessionId: "agy-sess-1", contextUsed: DEAD_CONVERSATION_SIZE });
  const second = conversationAgy({ agySessionId: "agy-sess-2" });
  const spawnOrder = [first.connection, second.connection];
  const harness = createSessionHarness({
    argv: ["--session-id=desktop-d"],
    agy: first,
    agyUsage: {
      inputTokens: REPLACEMENT_SIZE,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
    },
  });
  const deps = {
    ...harness.deps,
    startAgy: () => Promise.resolve({ connection: spawnOrder.shift() ?? second.connection, reason: "" }),
  };
  const results = (): number => harness.emitted.filter((line) => line.type === "result").length;
  const stdin = createLineStream();
  const running = runAcpSession(deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_turn"],
      appendSystemPrompt: "Answer in haiku.",
    }),
  );
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First" } });
  await waitUntil(() => results() === 1);
  first.closeIncoming();
  await Bun.sleep(1);
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second" } });
  await waitUntil(() => results() === 2);
  stdin.push(controlLine("ctx-1", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(harness.emitted, "ctx-1") !== undefined);
  stdin.end();
  await running;
  const firstPrompt = first.calls.find((call) => call.method === "session/prompt");
  const secondPrompt = second.calls.find((call) => call.method === "session/prompt");
  expect(second.calls.some((call) => call.method === "session/new")).toBe(true);
  for (const prompt of [firstPrompt, secondPrompt]) {
    expect(JSON.stringify(prompt?.params.prompt)).toContain("<bridge_instructions>");
    expect(JSON.stringify(prompt?.params.prompt)).toContain("Answer in haiku.");
    expect(JSON.stringify(prompt?.params.prompt)).toContain("### Server `ccd_turn`");
  }
  const answer = recordField(recordField(findControlReply(harness.emitted, "ctx-1"), "response"), "response");
  expect(answer?.totalTokens).toBe(REPLACEMENT_SIZE);
});

/** A transcript whose next read, when asked for, finds one planner step that held `STEP_SIZE` tokens. */
function slowTranscript(current: { inputTokens: number; outputTokens: number }): WakeupWatchPort {
  return {
    watch: (options: Parameters<WakeupWatchPort["watch"]>[0]) => ({
      resumeFromEnd: (): Promise<void> => Promise.resolve(),
      pollNow: async (): Promise<void> => {
        await Bun.sleep(READ_MS);
        const step: WakeupTranscriptStep = {
          kind: "planner",
          thinking: "",
          content: "Done.",
          toolCalls: [],
          usage: {
            ...current,
            cacheReadInputTokens: 0,
            cacheCreationInputTokens: 0,
          },
        };
        options.onStep(step);
      },
      stop: (): void => undefined,
    }),
  };
}

test("usage and context each wait for a fresh transcript read, even when an earlier total is available", async () => {
  const current = { inputTokens: USAGE_TOKENS, outputTokens: USAGE_OUTPUT_TOKENS };
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: conversationAgy({ agySessionId: "agy-sess-1" }),
    wakeupWatch: slowTranscript(current),
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);
  stdin.push(controlLine("usage-1", { subtype: "get_usage" }));
  await waitUntil(() => findControlReply(harness.emitted, "usage-1") !== undefined);
  const usage = recordField(findControlReply(harness.emitted, "usage-1"), "response");
  expect(usage?.subtype).toBe("success");
  const session = recordField(recordField(usage, "response"), "session");
  expect(Object.values(recordField(session, "model_usage") ?? {})).toEqual([
    expect.objectContaining({ inputTokens: USAGE_TOKENS, outputTokens: USAGE_OUTPUT_TOKENS }),
  ]);

  current.inputTokens = STEP_SIZE;
  current.outputTokens = 0;
  stdin.push(controlLine("ctx-1", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(harness.emitted, "ctx-1") !== undefined);
  stdin.end();
  await running;
  const answer = recordField(recordField(findControlReply(harness.emitted, "ctx-1"), "response"), "response");
  expect(answer?.totalTokens).toBe(STEP_SIZE);
});
