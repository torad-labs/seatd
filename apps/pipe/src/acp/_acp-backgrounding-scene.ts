import {
  controlLine,
  createFakeAgy,
  createLineStream,
  createSessionHarness,
  type FakeAgy,
  ROSTER_RESULT,
  type SessionHarness,
  updateEnvelope,
} from "./_acp-fake.ts";
import { waitUntil } from "./_acp-wait.ts";
import type { JsonRecord, WakeupTranscriptStep, WakeupWatcher, WakeupWatchPort } from "./acp.types.ts";
import { wireObject } from "./acp-json.policy.ts";
import { runAcpSession } from "./acp-session.service.ts";

/*
 * The between-turns `agy` backgrounding world: a scripted `agy` whose `run_command` becomes a background task, a
 * between-turn transcript the session watches, and the scenario runners the label tests drive.
 */

const WAKEUP_INPUT = 2400;
const WAKEUP_CACHE_READ = 38_000;
const WAKEUP_OUTPUT = 220;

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

function createBackgroundingAgy(withToolSummary = true): FakeAgy {
  let rawInput = wireObject([["CommandLine", "git push origin dev"]]);
  if (withToolSummary) {
    rawInput = wireObject([
      ["CommandLine", "git push origin dev"],
      ["toolSummary", "Pushing dev to origin"],
    ]);
  }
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
          rawInput,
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

async function runTranscriptWakeupScenario(agyFactory: () => FakeAgy = createBackgroundingAgy): Promise<{
  readonly harness: SessionHarness;
  readonly resultsAfterStray: number;
}> {
  const wakeup = createFakeWakeupPort();
  const harness = createSessionHarness({
    argv: ["--model=claude-antigravity--gem-4-neon"],
    agy: agyFactory(),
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

export { createBackgroundingAgy, createFakeWakeupPort, runTranscriptWakeupScenario, taskEventsOf };
