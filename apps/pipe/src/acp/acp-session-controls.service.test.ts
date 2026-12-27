import { expect, test } from "bun:test";
import { runAgyDesktop } from "../stream-v2/pipe-agy-desktop.service.ts";
import { loseAgy } from "./_acp-adopt-helpers.ts";
import { scriptedAgy, startingInTurn, turnResults, userLine } from "./_acp-config-scene.ts";
import {
  controlLine,
  createLineStream,
  createSessionHarness,
  findControlReply,
  type LineStream,
  parsedRecord,
  type SessionHarness,
} from "./_acp-fake.ts";
import { createFakeAgy, type FakeAgy, ROSTER_RESULT, updateOf } from "./_acp-fake-connection.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AgentAnswer } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for Desktop control-plane parity on `seatd-pipe --agy`: `priority: "now"` interrupt and
 * `cancel_async_message` queue operations, `background_tasks`, and `get_context_usage` with `thinking_tokens`.
 */

const SAMPLE_INPUT_TOKENS = 12_000;
const SAMPLE_CACHE_READ = 88_000;
const SAMPLE_OUTPUT_TOKENS = 2000;
const EXPECTED_TOTAL_TOKENS = 102_000;
const EXPECTED_PERCENT = 10;

async function runPriorityAndCancelScenario(): Promise<{
  readonly promptTexts: readonly string[];
  readonly harness: SessionHarness;
}> {
  const firstPrompt = Promise.withResolvers<AgentAnswer>();
  const promptTexts: string[] = [];
  const agy = createFakeAgy(async (method, params) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      promptTexts.push(JSON.stringify(params.prompt));
      if (promptTexts.length === 1) {
        return await firstPrompt.promise;
      }
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-first", message: { role: "user", content: "Long running turn" } });
  await waitUntil(() => promptTexts.length === 1);
  stdin.push({
    type: "user",
    uuid: "u-cancel",
    priority: "later",
    message: { role: "user", content: "Please cancel me" },
  });
  stdin.push({
    type: "user",
    uuid: "u-urgent",
    priority: "now",
    message: { role: "user", content: "Urgent stop!" },
  });
  await waitUntil(() => agy.calls.some((call) => call.method === "stop"));
  const cancel = { subtype: "cancel_async_message", ...wireObject([["message_uuid", "u-cancel"]]) };
  stdin.push(controlLine("cancel-1", cancel));
  await waitUntil(() => findControlReply(harness.emitted, "cancel-1") !== undefined);
  firstPrompt.resolve({ kind: "result", result: { stopReason: "cancelled" } });
  stdin.end();
  await running;
  return { promptTexts, harness };
}

test("interrupts running turn on priority now and cancels queued messages via cancel_async_message", async () => {
  const { promptTexts, harness } = await runPriorityAndCancelScenario();
  expect(promptTexts).toHaveLength(2);
  expect(promptTexts[1]).toContain("Urgent stop!");
  expect(promptTexts[1]).not.toContain("Please cancel me");
  expect(findControlReply(harness.emitted, "cancel-1")).toMatchObject({
    type: "control_response",
    response: {
      subtype: "success",
      response: wireObject([
        ["cancelled", true],
        ["message_uuid", "u-cancel"],
      ]),
    },
  });
  const queueOps = harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((entry) => stringField(entry, "type") === "queue-operation");
  expect(queueOps.map((entry) => stringField(entry, "operation"))).toEqual(["enqueue", "remove"]);
});

const LOW = { subtype: "apply_flag_settings", settings: { effortLevel: "low" } };
const CHANGE = controlLine("effort", LOW);
const REOPEN = controlLine("reopen", { subtype: "initialize" });
const APPLIED = { outcome: "applied", order: ["b", "a"] };
const AFTER_CHANGE = { outcome: "applied", order: ["a", "b"] };

/**
 * While the replacement open is held, Desktop sends A for later, repeats the effort, sends B for later and presses
 * Send now on B. An `agy` in `between` is started before the replacement, and answers as it does.
 */
async function sendBehindChange(
  first: FakeAgy,
  run: typeof runAcpSession,
  prepare: (stdin: LineStream, harness: SessionHarness, second: FakeAgy) => Promise<void>,
  between: readonly FakeAgy[] = [],
): Promise<{ outcome: string | undefined; order: (string | undefined)[]; replies: (string | undefined)[] }> {
  const opened = Promise.withResolvers<void>();
  const second = scriptedAgy({ openHeld: opened.promise });
  const harness = createSessionHarness({ argv: ["--model=claude-antigravity--gem-4-neon"], agy: first });
  const stdin = createLineStream();
  const running = run(startingInTurn(harness, [first, ...between, second]), stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  await prepare(stdin, harness, second);
  stdin.push({ ...userLine("a"), priority: "later" });
  stdin.push(CHANGE);
  stdin.push({ ...userLine("b"), priority: "later" });
  const now = { subtype: "update_queued_message", priority: "now", ...wireObject([["message_uuid", "b"]]) };
  stdin.push(controlLine("now", now));
  await waitUntil(() => findControlReply(harness.emitted, "now") !== undefined, "Send now answered");
  opened.resolve();
  stdin.end();
  await running;

  const response = recordField(findControlReply(harness.emitted, "now"), "response");
  const outcome = stringField(recordField(response, "response"), "outcome");
  const order = turnResults(harness.emitted).map((result) => stringField(result, "user_message_uuid"));
  const replies = harness.emitted
    .filter((line) => findControlReply([line], "effort") !== undefined)
    .map((line) => stringField(recordField(line, "response"), "subtype"));
  return { outcome, order, replies };
}

const HIGH = controlLine("effort", { ...LOW, settings: { effortLevel: "high" } });
const FLAGS = controlLine("effort", { ...LOW, settings: { ...LOW.settings, ultracode: false } });

test.each([
  ["the change reopening agy", [CHANGE], APPLIED],
  ["the change queued behind the open", [REOPEN, CHANGE], APPLIED],
  ["a different effort under its id", [HIGH], AFTER_CHANGE],
  ["a different write translated to the same effort", [FLAGS], AFTER_CHANGE],
  ["the same effort under a different id", [controlLine("other", LOW)], AFTER_CHANGE],
  ["only an already answered change", [REOPEN], AFTER_CHANGE],
] as const)("Send now when Desktop repeats an effort with %s", async (_name, opening, expected) => {
  const first = scriptedAgy();
  const seen = await sendBehindChange(first, runAgyDesktop, async (stdin, harness, second) => {
    stdin.push(CHANGE);
    await waitUntil(() => findControlReply(harness.emitted, "effort") !== undefined);
    await loseAgy(harness, first);
    for (const line of opening) {
      stdin.push(line);
    }
    await waitUntil(() => second.calls.some((call) => call.method === "reopen"));
  });
  const requests = [CHANGE, ...opening, CHANGE].filter((line) => line.request_id === "effort");
  expect(seen).toEqual({ ...expected, replies: requests.map(() => "success") });
});

/** `agy` is lost in the middle of a turn, so both changes wait for that turn; the next `agy` refuses to start. */
test.each([
  ["alone", runAcpSession, [CHANGE, CHANGE]],
  ["sharing its id with a different write", runAgyDesktop, [CHANGE, CHANGE, HIGH]],
] as const)("one reply leaves a still-pending repeat %s", async (_name, run, changes) => {
  const turn = Promise.withResolvers<AgentAnswer>();
  const first = createFakeAgy((method) => {
    if (method === "prompt") {
      return turn.promise;
    }
    return { kind: "result", result: ROSTER_RESULT };
  });
  const refusing = scriptedAgy({ refuse: () => "first effort refused" });
  const prepare = async (stdin: LineStream, harness: SessionHarness, second: FakeAgy): Promise<void> => {
    stdin.push(userLine("lost"));
    await waitUntil(() => first.calls.some((call) => call.method === "prompt"));
    await loseAgy(harness, first);
    for (const change of changes) {
      stdin.push(change);
    }
    stdin.push(controlLine("fence", { subtype: "get_binary_version" }));
    await waitUntil(() => findControlReply(harness.emitted, "fence") !== undefined);
    turn.resolve({ kind: "result", result: { stopReason: "end_turn" } });
    await waitUntil(() => second.calls.some((call) => call.method === "reopen"));
    // The second effort is still being served. Keep A waiting behind the same open.
    stdin.push(REOPEN);
  };
  const seen = await sendBehindChange(first, run, prepare, [refusing]);
  const { outcome, order } = APPLIED;
  expect(seen).toEqual({
    outcome,
    order: ["lost", ...order],
    replies: ["error", ...changes.map(() => "success")],
  });
});

function createTaskAndThinkingAgy(promptGate: PromiseWithResolvers<AgentAnswer>): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "open") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "prompt") {
      self.emit(
        updateOf({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking through the plan" },
        }),
      );
      self.emit(
        updateOf({
          sessionUpdate: "tool_call",
          toolCallId: "bash-1",
          name: "run_command",
          title: "Run tests",
          kind: "execute",
          rawInput: wireObject([["CommandLine", "bun test"]]),
        }),
      );
      return await promptGate.promise;
    }
    return { kind: "result", result: {} };
  });
}

async function runTasksAndUsageScenario(): Promise<SessionHarness> {
  const promptGate = Promise.withResolvers<AgentAnswer>();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createTaskAndThinkingAgy(promptGate),
    agyUsage: {
      inputTokens: SAMPLE_INPUT_TOKENS,
      cacheReadInputTokens: SAMPLE_CACHE_READ,
      cacheCreationInputTokens: 0,
      outputTokens: SAMPLE_OUTPUT_TOKENS,
    },
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Run tests" } });
  await waitUntil(() =>
    harness.emitted.some((line) => line.type === "system" && line.subtype === "task_started"),
  );
  stdin.push(
    controlLine(
      "bg-1",
      wireObject([
        ["subtype", "background_tasks"],
        ["tool_use_id", "bash-1"],
      ]),
    ),
  );
  await waitUntil(() => findControlReply(harness.emitted, "bg-1") !== undefined);
  promptGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  stdin.push(controlLine("ctx-1", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(harness.emitted, "ctx-1") !== undefined);
  stdin.end();
  await running;
  return harness;
}

test("answers get_context_usage from fallback agy transcript usage, and background_tasks by what is so", async () => {
  const harness = await runTasksAndUsageScenario();
  // The command is still agy's foreground call: nothing was released, and Desktop is told so in as many words.
  const answer = recordField(findControlReply(harness.emitted, "bg-1"), "response");
  expect(answer?.subtype).toBe("success");
  const said = recordField(answer, "response");
  expect(said?.backgrounded).toBe(false);
  expect(said?.error_code).toBe("unsupported_request");
  expect(stringField(said, "reason")).toContain("agy offers no way");
  const row = harness.emitted.find(
    (line) => line.subtype === "task_started" && line.tool_use_id === "bash-1",
  );
  expect(row?.is_backgrounded).toBe(false);
  // `agy` then ended the turn over the command with no word of its end, so it may still run: Desktop is sent the
  // list that names its row before the turn's result, at which it takes every row not in the background for stopped.
  const listAt = harness.emitted.findIndex((line) => line.subtype === "background_tasks_changed");
  expect(listAt).toBeGreaterThan(-1);
  expect(listAt).toBeLessThan(harness.emitted.findIndex((line) => line.type === "result"));
  const listed = arrayField(harness.emitted[listAt], "tasks")
    .filter(isJsonRecord)
    .map((task) => task.task_id);
  expect(listed).toEqual([row?.task_id]);
  expect(harness.emitted).toContainEqual(
    expect.objectContaining({ type: "system", subtype: "thinking_tokens" }),
  );
  const ctxBody = recordField(
    recordField(findControlReply(harness.emitted, "ctx-1"), "response"),
    "response",
  );
  const result = harness.emitted.find((line) => line.type === "result");
  expect(result).not.toHaveProperty("seatd_usage_source");
  expect(result?.seatd_context_tokens).toBe(EXPECTED_TOTAL_TOKENS);
  expect(ctxBody?.totalTokens).toBe(EXPECTED_TOTAL_TOKENS);
  expect(ctxBody?.percentage).toBe(EXPECTED_PERCENT);
});
