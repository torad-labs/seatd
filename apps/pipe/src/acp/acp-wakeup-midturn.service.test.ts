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
import type { AcpAnswer, WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { stringField } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";
import { parseWakeupStepsFromChunk } from "./acp-wakeup.policy.ts";

/*
 * Behavior test for mid-turn transcript flushing when `agy acp` holds `session/prompt` open while a
 * background command runs: verifies the watcher stays unpaused, intermediate `PLANNER_RESPONSE` text flushes
 * immediately to Desktop and Claude JSONL without emitting `result` early, and `session_state_changed` wraps
 * the user turn cleanly.
 */

const STEP_MID_BG = 160;
const STEP_MID_WAIT = 167;
const STEP_MID_FINAL = 178;
/** A later step agy's transcript repeats the turn's final reply in, as a late poll reads it. */
const STEP_LATE_REPEAT = 179;
/** Long enough for a late planner step to be turned into a reply, were it to be one. */
const LATE_STEP_SETTLE_MS = 100;

function createMidTurnWakeupPort(): {
  readonly port: WakeupWatchPort;
  isPaused(): boolean;
  emit(step: WakeupTranscriptStep): void;
} {
  let paused = true;
  let sink: ((step: WakeupTranscriptStep) => void) | undefined;
  return {
    isPaused: (): boolean => paused,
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
          stop: (): void => {
            paused = true;
            sink = undefined;
          },
        };
      },
    },
  };
}

function createLongPromptAgy(promptGate: PromiseWithResolvers<AcpAnswer>): FakeAgy {
  return createFakeAgy((method, _params, self) => {
    if (method === "session/new") {
      return { kind: "result", result: ROSTER_RESULT };
    }
    if (method === "session/prompt") {
      self.emit(
        updateEnvelope({
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Waiting for the remote suite on mac." },
        }),
      );
      return promptGate.promise;
    }
    return { kind: "result", result: {} };
  });
}

function emitMidTurnWaitSteps(wakeup: ReturnType<typeof createMidTurnWakeupPort>): void {
  wakeup.emit({
    kind: "tool_result",
    stepIndex: STEP_MID_BG,
    status: "RUNNING",
    content: "Tool is running as a background task with task id: agy-sess-1/task-160\nTask Description: mac",
    backgroundTaskId: "agy-sess-1/task-160",
    backgroundDescription: "mac",
  });
  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_MID_WAIT,
    thinking: "",
    content: "Waiting for the remote suite on mac.",
    toolCalls: [],
    usage: undefined,
  });
}

async function emitMidTurnCompletionSteps(
  agy: FakeAgy,
  wakeup: ReturnType<typeof createMidTurnWakeupPort>,
  harness: ReturnType<typeof createSessionHarness>,
): Promise<void> {
  wakeup.emit({
    kind: "wakeup_message",
    sender: "agy-sess-1/task-160",
    taskId: "agy-sess-1/task-160",
    status: "completed",
    summary: "All tests passed.",
  });
  agy.emit(
    updateEnvelope({ sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Mac passed." } }),
  );
  await waitUntil(() => harness.emitted.some((line) => JSON.stringify(line).includes("Mac passed.")));
  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_MID_FINAL,
    thinking: "",
    content: "Mac passed.",
    toolCalls: [],
    usage: undefined,
  });
}

test("flushes intermediate PLANNER_RESPONSE and background task mid-turn while session/prompt stays open", async () => {
  const promptGate = Promise.withResolvers<AcpAnswer>();
  const agy = createLongPromptAgy(promptGate);
  const wakeup = createMidTurnWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined && !wakeup.isPaused());
  stdin.push({ type: "user", uuid: "u-mid", message: { role: "user", content: "Run mac suite" } });
  await waitUntil(() =>
    harness.emitted.some((line) => JSON.stringify(line).includes("Waiting for the remote suite on mac.")),
  );
  expect(wakeup.isPaused()).toBe(false);
  emitMidTurnWaitSteps(wakeup);
  await waitUntil(() =>
    harness.emitted.some(
      (line) => line.type === "assistant" && JSON.stringify(line).includes("Waiting for the remote suite"),
    ),
  );
  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(0);
  expect(harness.transcriptLines.some((line) => line.includes("Waiting for the remote suite on mac."))).toBe(
    true,
  );
  await emitMidTurnCompletionSteps(agy, wakeup, harness);
  promptGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;

  expect(harness.emitted.filter((line) => line.type === "result")).toHaveLength(1);
  expect(harness.emitted.filter((line) => line.type === "assistant")).toHaveLength(2);
  const states = harness.emitted
    .filter((line) => line.type === "system" && line.subtype === "session_state_changed")
    .map((line) => stringField(line, "state"));
  expect(states).toEqual(["running", "idle"]);
});

test("Desktop gets the wait match even when the task banner fills the preview and agy clips the status", async () => {
  const promptGate = Promise.withResolvers<AcpAnswer>();
  const wakeup = createMidTurnWakeupPort();
  const harness = createSessionHarness({
    argv: [],
    agy: createLongPromptAgy(promptGate),
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init") !== undefined);
  stdin.push({ type: "user", uuid: "wait", message: { role: "user", content: "Wait for worker" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "stream_event"));
  const bannerLength = 180;
  const record = JSON.stringify({
    type: "SYSTEM_MESSAGE",
    content:
      '[Message] sender=agy-sess-1/task-160 content=Task id "agy-sess-1/task-160" finished with result:\n' +
      `${"x".repeat(bannerLength)}\nCommand exited with code 0.\n\nCommand output:\n` +
      '{"ok":true,"command":"wait","result":{"seat":"worker","matched":"waiting","status":{"lastAssistant":{"text":"private',
  });
  emitMidTurnWaitSteps(wakeup);
  for (const step of parseWakeupStepsFromChunk(record)) {
    wakeup.emit(step);
  }
  promptGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  stdin.end();
  await running;
  const start = harness.emitted.find((line) => line.subtype === "task_started");
  const notices = harness.emitted.filter((line) => line.subtype === "task_notification");
  expect(notices).toHaveLength(1);
  expect(notices[0]?.task_id).toBe(start?.task_id);
  expect(notices[0]?.summary).toBe("worker reached waiting");
});

test("a late repeat of the final reply after a flushed mid-turn step is not a second reply", async () => {
  const promptGate = Promise.withResolvers<AcpAnswer>();
  const agy = createLongPromptAgy(promptGate);
  const wakeup = createMidTurnWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy,
    wakeupWatch: wakeup.port,
  });
  const stdin = createLineStream();
  const running = runAcpSession(harness.deps, stdin.iterable);
  stdin.push(controlLine("init-1", { subtype: "initialize" }));
  await waitUntil(() => findControlReply(harness.emitted, "init-1") !== undefined && !wakeup.isPaused());
  stdin.push({ type: "user", uuid: "u-mid", message: { role: "user", content: "Run mac suite" } });
  await waitUntil(() =>
    harness.emitted.some((line) => JSON.stringify(line).includes("Waiting for the remote suite on mac.")),
  );
  emitMidTurnWaitSteps(wakeup);
  await emitMidTurnCompletionSteps(agy, wakeup, harness);
  promptGate.resolve({ kind: "result", result: { stopReason: "end_turn" } });
  await waitUntil(() => harness.emitted.some((line) => line.type === "result"));
  // The turn's reply is the final step's alone, not the flushed step's text run into it, so the repeat is known.
  wakeup.emit({
    kind: "planner",
    stepIndex: STEP_LATE_REPEAT,
    thinking: "",
    content: "Mac passed.",
    toolCalls: [],
    usage: undefined,
  });
  await Bun.sleep(LATE_STEP_SETTLE_MS);
  stdin.end();
  await running;

  expect(harness.emitted.filter((line) => line.type === "assistant")).toHaveLength(2);
});
