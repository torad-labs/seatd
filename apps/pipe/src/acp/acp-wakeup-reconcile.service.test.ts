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
import type { WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { stringField, wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * Behavior tests for transcript-authoritative ACP sync guarantees on `seatd-pipe --acp`:
 * - backgrounded commands during unsolicited ACP self-turns unblock immediately via `GENERIC(RUNNING)` and
 *   close cleanly on final `PLANNER_RESPONSE` without wedging until the background task exits;
 * - thinking pauses longer than `unsolicitedIdleMs` do not split into bogus `end_turn` messages;
 * - dropped ACP message chunks are backfilled from `PLANNER_RESPONSE` before turn close;
 * - unarmed new `PLANNER_RESPONSE` steps reconcile without `[Message]`, and control requests trigger `pollNow`.
 */

const FAST_IDLE_MS = 25;
const THINKING_PAUSE_MS = 50;
const STEP_BG = 4276;
const STEP_FINAL = 4277;
const STEP_BACKFILL = 10;
const STEP_UNARMED = 11;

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

async function emitBackgroundedSelfTurn(
  agy: FakeAgy,
  wakeup: FakeWakeupController,
  harness: SessionHarness,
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

function emitLateBackgroundExit(agy: FakeAgy, wakeup: FakeWakeupController): void {
  agy.emit(
    updateEnvelope({
      sessionUpdate: "tool_call_update",
      toolCallId: "bg-call-1",
      status: "completed",
      rawOutput: "All 86 tests passed",
    }),
  );
  wakeup.emit({
    kind: "wakeup_message",
    sender: "agy-sess-1/task-4276",
    taskId: "agy-sess-1/task-4276",
    status: "completed",
    summary: "Command exited with code 0.",
  });
}

test("unsolicited ACP self-turn survives thinking pause, unblocks backgrounded tool via transcript, and ignores late tool_call_update", async () => {
  const { agy, wakeup, harness, stdin, running } = await startInitializedSession();
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Checking build results..." },
    }),
  );
  await Bun.sleep(THINKING_PAUSE_MS);
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(0);
  expect(wakeup.isPaused()).toBe(false);

  await emitBackgroundedSelfTurn(agy, wakeup, harness);
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);
  await waitUntil(() => countToolResultsFor(harness, "bg-call-1") === 1);
  expect(countToolResultsFor(harness, "bg-call-1")).toBe(1);
  expect(harness.records.at(-1)?.isBusy).toBe(false);

  emitLateBackgroundExit(agy, wakeup);
  stdin.end();
  await running;

  expect(countToolResultsFor(harness, "bg-call-1")).toBe(1);
  expect(harness.emitted).toContainEqual(
    expect.objectContaining(
      wireObject([
        ["type", "system"],
        ["subtype", "task_started"],
        ["task_id", "agy-sess-1/task-4276"],
        ["task_type", "local_bash"],
      ]),
    ),
  );
  expect(harness.emitted).toContainEqual(
    expect.objectContaining(
      wireObject([
        ["type", "system"],
        ["subtype", "task_notification"],
        ["task_id", "agy-sess-1/task-4276"],
        ["status", "completed"],
      ]),
    ),
  );
});

test("backfills dropped ACP reply text on final PLANNER_RESPONSE, reconciles unarmed wakeups, and polls on host_sleep_notice", async () => {
  const { agy, wakeup, harness, stdin, running } = await startInitializedSession();
  agy.emit(
    updateEnvelope({
      sessionUpdate: "agent_thought_chunk",
      content: { type: "text", text: "Preparing summary." },
    }),
  );
  await waitUntil(() => harness.emitted.some((line) => JSON.stringify(line).includes("Preparing summary.")));
  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_BACKFILL,
    thinking: "Preparing summary.",
    content: "Backfilled final reply from transcript.",
    toolCalls: [],
    usage: undefined,
  });
  await waitUntil(() => harness.emitted.filter((line) => line.type === "result").length === 1);
  expect(JSON.stringify(harness.emitted)).toContain("Backfilled final reply from transcript.");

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
