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
import type { AcpAnswer, JsonRecord } from "./acp.types.ts";
import type { MemoryFileText } from "./acp-context.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { parseAgyTranscriptUsage } from "./acp-transcript.policy.ts";

/*
 * Behavior tests for Desktop control-plane parity on `seatd-pipe --acp`: the bridge's own guidance and memory
 * reaching `agy` while Desktop's `appendSystemPrompt` never does (doc 37 §10, decision 2),
 * `priority: "now"` interrupt + `cancel_async_message` queue operations, `background_tasks`,
 * and `get_context_usage` + `thinking_tokens`.
 */

const SAMPLE_INPUT_TOKENS = 12_000;
const SAMPLE_CACHE_READ = 88_000;
const SAMPLE_OUTPUT_TOKENS = 2000;
const EXPECTED_TOTAL_TOKENS = 102_000;
const EXPECTED_PERCENT = 10;
const TAIL_INPUT_TOKENS = 400;
const TAIL_CACHE_READ = 600;
const TAIL_OUTPUT_TOKENS = 50;

const DESKTOP_APPEND = "Desktop-only rule kappa-93: answer in haiku.";
const MEMORY_LAW = "Memory law zeta-41: verify before claiming.";
const CLAUDE_MEMORY: readonly MemoryFileText[] = [
  { path: "/home/u/.claude/CLAUDE.md", type: "User", text: MEMORY_LAW },
];

function appendOf(agy: FakeAgy, method: string): string | undefined {
  const meta = recordField(agy.calls.find((call) => call.method === method)?.params, "_meta");
  return stringField(recordField(recordField(meta, "antigravity"), "systemPrompt"), "append");
}

test("without native append, the first fresh prompt carries the bridge's guide and memory but never Desktop's appendSystemPrompt", async () => {
  const prompts: JsonRecord[] = [];
  const agy = createFakeAgy((method, params) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      prompts.push(params);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const argv = ["--model=claude-antigravity--gem-4-neon"];
  const harness = createSessionHarness({ argv, agy, claudeMemory: CLAUDE_MEMORY });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_turn"],
      appendSystemPrompt: DESKTOP_APPEND,
    }),
  );
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "First question" } });
  stdin.push({ type: "user", uuid: "u-2", message: { role: "user", content: "Second question" } });
  stdin.end();
  await running;

  expect(JSON.stringify(prompts[0])).toContain("<bridge_instructions>");
  expect(JSON.stringify(prompts[0])).toContain("call_mcp_tool");
  expect(JSON.stringify(prompts[0])).toContain(MEMORY_LAW);
  expect(JSON.stringify(prompts[0])).toContain("First question");
  expect(JSON.stringify(prompts[1])).not.toContain("<bridge_instructions>");
  expect(JSON.stringify(agy.calls)).not.toContain("kappa-93");
  expect(JSON.stringify(harness.transcriptLines)).not.toContain("kappa-93");
  expect(JSON.stringify(harness.transcriptLines)).not.toContain(MEMORY_LAW);
  const replays = harness.emitted.filter((line) => line.type === "user" && line.isReplay === true);
  expect(JSON.stringify(replays)).not.toContain("<bridge_instructions>");
});

test("the native append carries the bridge's guide and memory on session/new alone, never Desktop's appendSystemPrompt", async () => {
  const prompts: JsonRecord[] = [];
  const agy = createFakeAgy((method, params) => {
    if (method === "initialize") {
      return {
        kind: "result",
        result: { agentCapabilities: { _meta: { antigravity: { systemPrompt: { append: true } } } } },
      };
    }
    if (method === "session/new" || method === "session/resume") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      prompts.push(params);
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const argv = ["--model=claude-antigravity--gem-4-neon"];
  const harness = createSessionHarness({ argv, agy, claudeMemory: CLAUDE_MEMORY });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(
    controlLine("init-1", {
      subtype: "initialize",
      sdkMcpServers: ["ccd_view", "ccd_turn"],
      sdkMcpServerManifests: wireObject([
        ["ccd_view", { toolsListResult: { tools: [{ name: "show_pane" }] } }],
      ]),
      appendSystemPrompt: ["Use `mcp__ccd_view__show_pane` for diffs.", DESKTOP_APPEND],
    }),
  );
  stdin.push(controlLine("set-1", { subtype: "mcp_set_servers", sdkMcpServers: ["ccd_turn", "ccd_view"] }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Open the diff" } });
  stdin.end();
  await running;
  const appended = appendOf(agy, "session/new");
  expect(appended).toContain("call_mcp_tool");
  expect(appended).toContain("`ccd_view`: show_pane");
  expect(appended).toContain(MEMORY_LAW);
  // The refresh resume appends nothing: agy adds a resume's append to what the session already holds.
  expect(appendOf(agy, "session/resume")).toBeUndefined();
  expect(JSON.stringify(agy.calls)).not.toContain("kappa-93");
  expect(JSON.stringify(agy.calls)).not.toContain("mcp__ccd_view__show_pane");
  expect(JSON.stringify(prompts[0])).not.toContain("<bridge_instructions>");
  expect(JSON.stringify(prompts[0])).toContain("Open the diff");
});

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

test("answers get_context_usage from fallback agy transcript usage and handles background_tasks", async () => {
  const harness = await runTasksAndUsageScenario();
  expect(findControlReply(harness.emitted, "bg-1")).toMatchObject({
    response: { subtype: "success", response: { backgrounded: true } },
  });
  expect(harness.emitted).toContainEqual(
    expect.objectContaining({ type: "system", subtype: "thinking_tokens" }),
  );
  const ctxBody = recordField(
    recordField(findControlReply(harness.emitted, "ctx-1"), "response"),
    "response",
  );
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
