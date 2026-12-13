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
  taskRowId,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { recordField, stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * End-to-end pure session tests for reactive between-turn support on `seatd-pipe --acp`:
 * - Path A: `agy` transcript `[Message]` wakeups project background task completions, thinking, tool cards,
 *   final assistant replies, `session_state_changed`, `result`, Claude JSONL transcript, and `sessionMap`;
 * - Path B: unsolicited between-turn ACP `session/update` notifications and `usage_update` context accounting.
 */

const WAKEUP_INPUT = 2400;
const WAKEUP_CACHE_READ = 38_000;
const WAKEUP_OUTPUT = 220;
const LIVE_USED = 45_000;
const LIVE_WINDOW = 500_000;
const FAST_IDLE_MS = 25;

interface FakeWakeupController {
  readonly port: WakeupWatchPort;
  isPaused(): boolean;
  emit(step: WakeupTranscriptStep): void;
}

function createFakeWakeupPort(): FakeWakeupController {
  let paused = true;
  let sink: ((step: WakeupTranscriptStep) => void) | undefined;
  return {
    isPaused: (): boolean => paused,
    emit: (step: WakeupTranscriptStep): void => {
      if (!paused) {
        sink?.(step);
      }
    },
    port: {
      watch: (options: Parameters<WakeupWatchPort["watch"]>[0]): WakeupWatcher => {
        sink = options.onStep;
        return {
          pause: (): void => {
            paused = true;
          },
          resumeFromEnd: (): Promise<void> => {
            paused = false;
            return Promise.resolve();
          },
          stop: (): void => {
            paused = true;
            sink = undefined;
          },
        };
      },
    },
  };
}

function createBackgroundingAgy(): FakeAgy {
  return createFakeAgy(async (method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(
        updateEnvelope({
          sessionUpdate: "tool_call",
          toolCallId: "push-call",
          name: "run_command",
          title: "Push dev",
          kind: "execute",
          rawInput: wireObject([["CommandLine", "git push origin dev"]]),
        }),
      );
      self.emit(
        updateEnvelope({
          sessionUpdate: "tool_call_update",
          toolCallId: "push-call",
          status: "completed",
          rawOutput:
            "Tool is running as a background task with task id: agy-sess-1/task-1235\nTask Description: git push origin dev",
        }),
      );
      self.emit(
        updateEnvelope({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting on the Mac check." },
        }),
      );
      await Promise.resolve();
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

function emitMergeWakeup(wakeup: FakeWakeupController): void {
  wakeup.emit({
    kind: "wakeup_message",
    sender: "agy-sess-1/task-1235",
    taskId: undefined,
    status: "running",
    summary: "Background command is still running after 600s: git push origin dev",
  });
  wakeup.emit({
    kind: "wakeup_message",
    sender: "agy-sess-1/task-1235",
    taskId: "agy-sess-1/task-1235",
    status: "completed",
    summary: "Command exited with code 0.",
  });
  wakeup.emit({
    kind: "planner",
    thinking: "Mac check passed, merging now.",
    content: "",
    toolCalls: [{ name: "run_command", input: wireObject([["CommandLine", "gh pr merge 75 --merge"]]) }],
    usage: {
      inputTokens: WAKEUP_INPUT,
      cacheReadInputTokens: WAKEUP_CACHE_READ,
      cacheCreationInputTokens: 0,
      outputTokens: WAKEUP_OUTPUT,
    },
  });
  wakeup.emit({
    kind: "tool_result",
    status: "DONE",
    content: "Merged pull request #75",
    backgroundTaskId: undefined,
    backgroundDescription: undefined,
  });
  wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "PR #75 is merged to main.",
    toolCalls: [],
    usage: undefined,
  });
}

async function runTranscriptWakeupScenario(): Promise<{
  readonly harness: SessionHarness;
  readonly resultsAfterStray: number;
}> {
  const wakeup = createFakeWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: createBackgroundingAgy(),
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  stdin.push({ type: "user", uuid: "u-1", message: { role: "user", content: "Push and merge" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result") && !wakeup.isPaused());
  wakeup.emit({
    kind: "planner",
    thinking: "",
    content: "Waiting on the Mac check.",
    toolCalls: [],
    usage: undefined,
  });
  const resultsAfterStray = harness.emitted.filter((line) => line.type === "result").length;
  emitMergeWakeup(wakeup);
  stdin.end();
  await running;
  return { harness, resultsAfterStray };
}

function taskEventsOf(emitted: readonly JsonRecord[], taskId: string): readonly JsonRecord[] {
  return emitted.filter(
    (line) =>
      line.type === "system" &&
      line.task_id === taskId &&
      (line.subtype === "task_started" ||
        line.subtype === "task_progress" ||
        line.subtype === "task_notification"),
  );
}

test("Path A: streams agy transcript reactive wakeup turns into Desktop and tracks backgrounded commands", async () => {
  const { harness, resultsAfterStray } = await runTranscriptWakeupScenario();
  expect(resultsAfterStray).toBe(1);
  const rowId = taskRowId(harness.emitted, "agy-sess-1/task-1235");
  expect(taskEventsOf(harness.emitted, rowId)).toEqual([
    expect.objectContaining(
      wireObject([
        ["subtype", "task_started"],
        ["tool_use_id", "agy-sess-1/task-1235"],
        ["task_type", "local_bash"],
        ["is_backgrounded", true],
      ]),
    ),
    expect.objectContaining(
      wireObject([
        ["subtype", "task_progress"],
        ["tool_use_id", "agy-sess-1/task-1235"],
        ["description", "git push origin dev"],
        ["summary", "Background command is still running after 600s: git push origin dev"],
      ]),
    ),
    expect.objectContaining(
      wireObject([
        ["subtype", "task_notification"],
        ["tool_use_id", "agy-sess-1/task-1235"],
        ["status", "completed"],
      ]),
    ),
  ]);
  const stateChanges = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(stateChanges).toEqual(["running", "idle", "running", "idle"]);
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(2);
  expect(JSON.stringify(harness.emitted)).toContain("gh pr merge 75 --merge");
  expect(JSON.stringify(harness.emitted)).toContain("PR #75 is merged to main.");
  const transcriptAssistantTexts = harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((entry) => stringField(entry, "type") === "assistant")
    .map((entry) => JSON.stringify(entry));
  expect(transcriptAssistantTexts.some((entry) => entry.includes("PR #75 is merged to main."))).toBe(true);
  const sessionId = harness.records.at(-1)?.sessionId ?? "";
  expect(harness.sessionMappings.get(sessionId)?.agySessionId).toBe("agy-sess-1");
  expect(harness.sessionMappings.get(sessionId)?.lastSyncedUuid).toEqual(expect.any(String));
});

test("Path B: promotes unsolicited between-turn ACP updates into Desktop turns and applies usage_update", async () => {
  const agy = createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    unsolicitedIdleMs: FAST_IDLE_MS,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined);

  agy.emit(updateEnvelope({ sessionUpdate: "usage_update", used: LIVE_USED, size: LIVE_WINDOW }));
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Scheduled timer fired." },
    }),
  );
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));

  stdin.push(controlLine("ctx-1", { subtype: "get_context_usage" }));
  await waitUntil(() => findControlReply(harness.emitted, "ctx-1") !== undefined);
  stdin.end();
  await running;

  const stateChanges = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(stateChanges).toEqual(["running", "idle"]);
  const assistant = harness.emitted.find((line): line is JsonRecord => line.type === "assistant");
  expect(JSON.stringify(assistant)).toContain("Scheduled timer fired.");
  const ctxBody = recordField(
    recordField(findControlReply(harness.emitted, "ctx-1"), "response"),
    "response",
  );
  const result = harness.emitted.find((line) => line.type === "result");
  expect(result?.seatd_context_tokens).toBe(LIVE_USED);
  expect(result).not.toHaveProperty("seatd_usage_source");
  expect(ctxBody?.totalTokens).toBe(LIVE_USED);
  expect(ctxBody?.maxTokens).toBe(LIVE_WINDOW);
});
