import { expect, test } from "bun:test";
import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  findControlReply,
  parsedRecord,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { AcpAnswer } from "./acp.types.ts";
import { arrayField, isJsonRecord, recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { parseAgyTranscriptUsage } from "./acp-transcript.policy.ts";

/*
 * Behavior tests for Desktop control-plane parity on `seatd-pipe --acp`: `priority: "now"` interrupt and
 * `cancel_async_message` queue operations, `background_tasks`, and `get_context_usage` with `thinking_tokens`.
 */

const SAMPLE_INPUT_TOKENS = 12_000;
const SAMPLE_CACHE_READ = 88_000;
const SAMPLE_OUTPUT_TOKENS = 2000;
const EXPECTED_TOTAL_TOKENS = 102_000;
const EXPECTED_PERCENT = 10;
const TAIL_INPUT_TOKENS = 400;
const TAIL_CACHE_READ = 600;
const TAIL_OUTPUT_TOKENS = 50;

async function runPriorityAndCancelScenario(): Promise<{
  readonly promptTexts: readonly string[];
  readonly harness: SessionHarness;
}> {
  const firstPrompt = Promise.withResolvers<AcpAnswer>();
  const promptTexts: string[] = [];
  const agy = createFakeAgy(async (method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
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
  stdin.push({ type: "user", uuid: "u-cancel", message: { role: "user", content: "Please cancel me" } });
  stdin.push({
    type: "user",
    uuid: "u-urgent",
    priority: "now",
    message: { role: "user", content: "Urgent stop!" },
  });
  await waitUntil(() => agy.calls.some((call) => call.method === "session/cancel"));
  stdin.push(
    controlLine(
      "cancel-1",
      wireObject([
        ["subtype", "cancel_async_message"],
        ["message_uuid", "u-cancel"],
      ]),
    ),
  );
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

function createTaskAndThinkingAgy(promptGate: PromiseWithResolvers<AcpAnswer>): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(
        updateEnvelope({
          sessionUpdate: "agent_thought_chunk",
          content: { type: "text", text: "Thinking through the plan" },
        }),
      );
      self.emit(
        updateEnvelope({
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
  const promptGate = Promise.withResolvers<AcpAnswer>();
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
  const sampleTail = JSON.stringify(
    wireObject([
      ["type", "PLANNER_RESPONSE"],
      ["input_tokens", TAIL_INPUT_TOKENS],
      ["cache_read_tokens", TAIL_CACHE_READ],
      ["output_tokens", TAIL_OUTPUT_TOKENS],
    ]),
  );
  expect(parseAgyTranscriptUsage(sampleTail)).toEqual({
    inputTokens: TAIL_INPUT_TOKENS,
    cacheReadInputTokens: TAIL_CACHE_READ,
    cacheCreationInputTokens: 0,
    outputTokens: TAIL_OUTPUT_TOKENS,
  });
});
