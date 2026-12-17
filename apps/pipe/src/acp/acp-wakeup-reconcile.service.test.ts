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
import { linesRead, waitUntil } from "./_acp-wait.ts";
import type { WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

const FAST_IDLE_MS = 25;
const THINKING_PAUSE_MS = 250;
const STEP_PLANNED_TOOLS = 4275;
const STEP_BG = 4276;
const STEP_FINAL = 4277;
const STEP_BACKFILL = 10;
const STEP_UNARMED = 11;
const THOUGHT_THEN_REPLY: RegExp = /Preparing summary\.[\s\S]*Backfilled final reply from transcript\./u;

interface FakeWakeupController {
  readonly port: WakeupWatchPort;
  isPaused(): boolean;
  readonly polls: number[];
  emit(step: WakeupTranscriptStep): void;
}

function createFakeWakeupPort(): FakeWakeupController {
  let paused = true;
  const polls: number[] = [];
  let sink: ((step: WakeupTranscriptStep) => void) | undefined;
  return {
    isPaused: (): boolean => paused,
    polls,
    emit: (step: WakeupTranscriptStep): void => {
      if (!paused || step.kind === "wakeup_message") {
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
          pollNow: (): Promise<void> => {
            polls.push(1);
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

function createIdleAgy(): FakeAgy {
  return createFakeAgy((method) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      return { kind: "result", result: { stopReason: "end_turn" } };
    }
    return { kind: "result", result: {} };
  });
}

async function startInitializedSession(): Promise<{
  readonly agy: FakeAgy;
  readonly wakeup: FakeWakeupController;
  readonly harness: SessionHarness;
  readonly stdin: ReturnType<typeof createLineStream>;
  readonly running: Promise<void>;
}> {
  const agy = createIdleAgy();
  const wakeup = createFakeWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
    unsolicitedIdleMs: FAST_IDLE_MS,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined && !wakeup.isPaused());
  return { agy, wakeup, harness, stdin, running };
}

/** agy can record a tool plan before delivering the corresponding ACP event. */
function emitPlannedCommand(wakeup: FakeWakeupController): void {
  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_PLANNED_TOOLS,
    thinking: "Checking build results...",
    content: "",
    toolCalls: [{ name: "run_command", input: wireObject([["CommandLine", "ctest"]]) }],
    usage: undefined,
  });
}

/** `agy` runs `ctest` in the background and replies; unless `isPlanWritten`, the transcript's plan opens the turn. */
async function emitBackgroundedSelfTurn(
  agy: FakeAgy,
  wakeup: FakeWakeupController,
  harness: SessionHarness,
  isPlanWritten = true,
): Promise<void> {
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call",
      toolCallId: "bg-call-1",
      name: "run_command",
      title: "Run CUDA ctests",
      kind: "execute",
      rawInput: wireObject([["CommandLine", "ctest"]]),
    }),
  );
  if (!isPlanWritten) {
    await linesRead();
    emitPlannedCommand(wakeup);
  }
  await waitUntil(() => harness.emitted.some((line) => JSON.stringify(line).includes("bg-call-1")));
  wakeup.emit({
    kind: "tool_result",
    stepIndex: STEP_BG,
    status: "RUNNING",
    content:
      "Tool is running as a background task with task id: agy-sess-1/task-4276\nTask Description: ctest",
    backgroundTaskId: "agy-sess-1/task-4276",
    backgroundDescription: "ctest",
  });
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_message_chunk",
      content: { type: "text", text: "Running the 86 CUDA ctests." },
    }),
  );
  await waitUntil(() =>
    harness.emitted.some((line) => JSON.stringify(line).includes("Running the 86 CUDA ctests.")),
  );
  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_FINAL,
    thinking: "",
    content: "Running the 86 CUDA ctests.",
    toolCalls: [],
    usage: undefined,
  });
}

function countToolResultsFor(harness: SessionHarness, toolCallId: string): number {
  return harness.transcriptLines
    .map((line) => parsedRecord(line))
    .filter((entry) => entry?.type === "user" && JSON.stringify(entry).includes(toolCallId)).length;
}

function emitCompletedTool(agy: FakeAgy, toolCallId: string): void {
  agy.emit(updateEnvelope({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" }));
}

test("an unsolicited wakeup survives a thinking pause and closes while its tool runs in the background", async () => {
  const { agy, wakeup, harness, stdin, running } = await startInitializedSession();
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Checking build results..." },
    }),
  );
  await linesRead();
  emitPlannedCommand(wakeup);
  await waitUntil(() =>
    harness.emitted.some((line) => JSON.stringify(line).includes("Checking build results")),
  );
  await Bun.sleep(THINKING_PAUSE_MS);
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(0);
  expect(harness.records.at(-1)?.isBusy).toBe(true);
  expect(wakeup.isPaused()).toBe(false);
  await emitBackgroundedSelfTurn(agy, wakeup, harness);
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);
  await waitUntil(() => countToolResultsFor(harness, "bg-call-1") === 1);
  expect(harness.records.at(-1)?.isBusy).toBe(false);
  expect(
    harness.emitted.some(
      (line) =>
        line.subtype === "task_started" &&
        line.tool_use_id === "agy-sess-1/task-4276" &&
        line.task_type === "local_bash",
    ),
  ).toBe(true);
  stdin.end();
  await running;
});

test("a late background completion still notifies without stalling a later text-only reply", async () => {
  const { agy, wakeup, harness, stdin, running } = await startInitializedSession();
  await emitBackgroundedSelfTurn(agy, wakeup, harness, false);
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);
  const nextReply = "A later wakeup has only this reply.";
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: nextReply } }),
  );
  emitCompletedTool(agy, "bg-call-1");
  emitCompletedTool(agy, "agy-sess-1/task-4276");
  await linesRead();
  wakeup.emit({ kind: "planner", thinking: "", content: nextReply, toolCalls: [], usage: undefined });

  try {
    await waitUntil(() =>
      harness.emitted.some(
        (line) =>
          line.subtype === "task_notification" &&
          line.tool_use_id === "agy-sess-1/task-4276" &&
          line.status === "completed",
      ),
    );
    await Bun.sleep(THINKING_PAUSE_MS);
    expect(countToolResultsFor(harness, "bg-call-1")).toBe(1);
    expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(2);
    expect(
      harness.emitted.filter((line) => line.type === "assistant" && JSON.stringify(line).includes(nextReply)),
    ).toHaveLength(1);
  } finally {
    stdin.end();
    await running;
  }
});

test("backfills dropped ACP reply text on final PLANNER_RESPONSE, reconciles unarmed wakeups, and polls on host_sleep_notice", async () => {
  const { agy, wakeup, harness, stdin, running } = await startInitializedSession();
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Preparing summary." },
    }),
  );
  await linesRead();
  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_BACKFILL,
    thinking: "Preparing summary.",
    content: "Backfilled final reply from transcript.",
    toolCalls: [],
    usage: undefined,
  });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);
  expect(JSON.stringify(harness.emitted)).toMatch(THOUGHT_THEN_REPLY);

  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_BACKFILL,
    thinking: "",
    content: "Duplicate step_index must be ignored.",
    toolCalls: [],
    usage: undefined,
  });
  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_UNARMED,
    thinking: "",
    content: "Unarmed transcript wakeup arrived.",
    toolCalls: [],
    usage: undefined,
  });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 2);
  expect(JSON.stringify(harness.emitted)).not.toContain("Duplicate step_index must be ignored.");
  expect(JSON.stringify(harness.emitted)).toContain("Unarmed transcript wakeup arrived.");

  stdin.push(controlLine("sleep-1", { subtype: "host_sleep_notice" }));
  stdin.push(controlLine("ctx-1", { subtype: "get_context_usage" }));
  await waitUntil(
    () =>
      findControlReply(harness.emitted, "sleep-1") !== undefined &&
      findControlReply(harness.emitted, "ctx-1") !== undefined,
  );
  expect(wakeup.polls).toHaveLength(2);
  stdin.end();
  await running;

  const states = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(states).toEqual(["running", "idle", "running", "idle"]);
});
